use crate::auth::{extract_client_ip, unix_now, verify_hmac_request, IpRateLimiter};
use crate::cache::TwoTierCache;
use crate::canonical::{canonicalize_text, parse_query_map, sanitize_css_family, CanonicalSubset};
use crate::config::{is_valid_font_id, ServerConfig};
pub use crate::http_proto::serve_with_graceful_shutdown;
use crate::http_proto::{
    build_not_modified_response, build_subset_ok_response, compute_strong_etag,
    handle_cors_preflight, if_none_match_matches, json_error, json_fallback_error,
    rate_limit_error,
};
use crate::metrics::Metrics;
use crate::subsetter::FontEngine;
use axum::body::Body;
use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;

const CSS_LICENSE_COMMENT: &str = "/* 此中文网页字体由文风字体（Windfonts）免费提供，您可以自由引用，请务必保留此授权许可标注 https://wenfeng.org/license */";

#[derive(Clone)]
pub struct AppState {
    pub config: ServerConfig,
    pub engine: Arc<FontEngine>,
    pub cache: Arc<TwoTierCache>,
    pub limiter: Arc<IpRateLimiter>,
    pub metrics: Arc<Metrics>,
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(handle_healthz))
        .route("/metrics", get(handle_metrics))
        .route(
            "/subset/:font_id/css",
            get(handle_subset_css).options(handle_cors_preflight),
        )
        .route(
            "/subset/:target",
            get(handle_subset_woff2).options(handle_cors_preflight),
        )
        .layer(middleware::from_fn_with_state(state.clone(), guard_raw_path))
        .with_state(state)
}

async fn guard_raw_path(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let raw = req.uri().path();
    let low = raw.to_ascii_lowercase();
    if raw.contains("..")
        || raw.contains('\\')
        || low.contains("%2e%2e")
        || low.contains("%2f")
        || low.contains("%5c")
        || low.contains("%00")
    {
        state.metrics.inc_request();
        state.metrics.inc_400();
        return json_error(StatusCode::BAD_REQUEST, "invalid_path", "path traversal rejected");
    }
    next.run(req).await
}

async fn handle_healthz(State(state): State<AppState>) -> impl IntoResponse {
    let (entries, bytes, disk_bytes) = state.cache.stats();
    Json(json!({
        "status": "ok",
        "loaded_fonts": state.engine.catalog_count(),
        "preprocessed_fonts": state.engine.preprocessed_count(),
        "woff2_quality": state.engine.woff2_quality(),
        "cache_entries": entries,
        "cache_bytes": bytes,
        "disk_cache_entries": state.cache.disk_entries(),
        "disk_cache_bytes": disk_bytes,
        "hmac_enabled": state.config.hmac_secret.is_some(),
    }))
}

async fn handle_metrics(State(state): State<AppState>) -> Response {
    let (entries, bytes, disk_bytes) = state.cache.stats();
    let body = state.metrics.render_prometheus(
        state.engine.catalog_count(),
        entries,
        bytes,
        disk_bytes,
        state.cache.disk_evictions_total(),
    );
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .expect("valid metrics response")
}

async fn handle_subset_woff2(
    State(state): State<AppState>,
    method: Method,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Path(target): Path<String>,
    uri: Uri,
) -> Response {
    let started = Instant::now();
    state.metrics.inc_request();
    if let Err(resp) = check_rate_limit(&state, &headers, peer.map(|c| c.0)) {
        return resp;
    }
    let Some(font_id) = target.strip_suffix(".woff2") else {
        state.metrics.inc_404();
        return json_error(StatusCode::NOT_FOUND, "not_found", "expected .woff2 resource");
    };
    let validated = match validate_subset_params(&state, font_id, uri.query()) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    if if_none_match_matches(&headers, &validated.canonical.etag) {
        state.metrics.inc_not_modified();
        let elapsed_us = started.elapsed().as_micros() as u64;
        state.metrics.record_http_duration(elapsed_us);
        return build_not_modified_response(
            &validated.canonical.etag,
            validated.canonical.codepoints.len(),
            elapsed_us as f64 / 1000.0,
            false,
        );
    }

    let engine = state.engine.clone();
    let metrics = state.metrics.clone();
    let fid = font_id.to_string();
    let cps = validated.canonical.codepoints.clone();
    let vertical = validated.vertical;

    let result = state
        .cache
        .get_or_try_init(&validated.canonical.cache_key, || async move {
            let sub_start = Instant::now();
            let out = engine.subset_woff2(&fid, cps, vertical).await?;
            metrics.record_subset_execution(sub_start.elapsed().as_micros() as u64);
            Ok(out)
        })
        .await;

    match result {
        Ok((woff2_bytes, hit_kind)) => {
            state.metrics.record_cache_outcome(hit_kind);
            let elapsed_us = started.elapsed().as_micros() as u64;
            state.metrics.record_http_duration(elapsed_us);
            let len = woff2_bytes.len();
            let body = if method == Method::HEAD {
                Body::empty()
            } else {
                Body::from(woff2_bytes)
            };
            build_subset_ok_response(
                "font/woff2",
                &validated.canonical.etag,
                validated.canonical.codepoints.len(),
                hit_kind.header_value(),
                elapsed_us as f64 / 1000.0,
                len,
                false,
                body,
            )
        }
        Err(err) => {
            state.metrics.inc_500();
            tracing::error!(font_id = font_id, error = %err, "subset generation failed");
            json_error(StatusCode::INTERNAL_SERVER_ERROR, "subset_failed", &err)
        }
    }
}

async fn handle_subset_css(
    State(state): State<AppState>,
    method: Method,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Path(font_id): Path<String>,
    uri: Uri,
) -> Response {
    let started = Instant::now();
    state.metrics.inc_request();
    if let Err(resp) = check_rate_limit(&state, &headers, peer.map(|c| c.0)) {
        return resp;
    }
    let validated = match validate_subset_params(&state, &font_id, uri.query()) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let spec = state.engine.get_spec(&font_id).expect("validated font_id");
    let raw_family = validated
        .family
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&spec.default_family);
    let Some(safe_family) = sanitize_css_family(raw_family) else {
        state.metrics.inc_400();
        return json_error(StatusCode::BAD_REQUEST, "invalid_family", "invalid CSS family name");
    };

    let mut q = format!(
        "text={}&vertical={}",
        urlencoding::encode(&validated.canonical.canonical_text),
        if validated.vertical { "1" } else { "0" }
    );
    if let Some(ref sig) = validated.sig {
        q.push_str(&format!("&sig={}", urlencoding::encode(sig)));
    }
    if let Some(exp) = validated.exp {
        q.push_str(&format!("&exp={exp}"));
    }

    let css = format!(
        "{CSS_LICENSE_COMMENT}\n@font-face{{font-family:\"{safe_family}\";src:url(\"/subset/{font_id}.woff2?{q}\") format(\"woff2\");font-display:swap;unicode-range:{};}}\n",
        validated.canonical.unicode_range
    );
    let css_etag = compute_strong_etag(css.as_bytes());

    if if_none_match_matches(&headers, &css_etag) {
        state.metrics.inc_not_modified();
        let elapsed_us = started.elapsed().as_micros() as u64;
        state.metrics.record_http_duration(elapsed_us);
        return build_not_modified_response(
            &css_etag,
            validated.canonical.codepoints.len(),
            elapsed_us as f64 / 1000.0,
            true,
        );
    }

    let elapsed_us = started.elapsed().as_micros() as u64;
    state.metrics.record_http_duration(elapsed_us);
    let css_len = css.len();
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(css)
    };
    build_subset_ok_response(
        "text/css; charset=utf-8",
        &css_etag,
        validated.canonical.codepoints.len(),
        "HIT",
        elapsed_us as f64 / 1000.0,
        css_len,
        true,
        body,
    )
}

struct ValidatedParams {
    canonical: CanonicalSubset,
    vertical: bool,
    family: Option<String>,
    sig: Option<String>,
    exp: Option<u64>,
}

fn check_rate_limit(
    state: &AppState,
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
) -> Result<(), Response> {
    let ip = extract_client_ip(headers, peer);
    state.limiter.check(ip).map_err(|retry_secs| {
        state.metrics.inc_429();
        rate_limit_error(retry_secs)
    })
}

fn validate_subset_params(
    state: &AppState,
    font_id: &str,
    raw_query: Option<&str>,
) -> Result<ValidatedParams, Response> {
    if !is_valid_font_id(font_id) {
        state.metrics.inc_400();
        return Err(json_error(StatusCode::BAD_REQUEST, "invalid_font_id", "invalid font_id"));
    }
    if state.engine.get_spec(font_id).is_none() {
        state.metrics.inc_404();
        return Err(json_error(StatusCode::NOT_FOUND, "unknown_font", "font_id not in catalog"));
    }
    let params = parse_query_map(raw_query.unwrap_or("")).map_err(|msg| {
        state.metrics.inc_400();
        json_error(StatusCode::BAD_REQUEST, "invalid_query", msg)
    })?;

    let text = params.get("text").map(String::as_str).unwrap_or("");
    let vertical = matches!(params.get("vertical").map(String::as_str), Some("1" | "true"));
    let exp = match params.get("exp").filter(|s| !s.is_empty()) {
        Some(raw) => Some(raw.parse::<u64>().map_err(|_| {
            state.metrics.inc_400();
            json_error(StatusCode::BAD_REQUEST, "invalid_exp", "exp must be integer timestamp")
        })?),
        None => None,
    };

    let canonical = canonicalize_text(font_id, text, vertical, state.config.max_unique_chars)
        .map_err(|err| {
            state.metrics.inc_400();
            json_fallback_error(
                StatusCode::BAD_REQUEST,
                err.code(),
                err.message(),
                state.config.max_unique_chars,
            )
        })?;

    verify_hmac_request(
        state.config.hmac_secret.as_deref(),
        font_id,
        &canonical,
        params.get("sig").map(String::as_str),
        exp,
        unix_now(),
    )
    .map_err(|e| {
        state.metrics.inc_403();
        json_error(StatusCode::FORBIDDEN, e.code(), e.message())
    })?;

    Ok(ValidatedParams {
        canonical,
        vertical,
        family: params.get("family").cloned(),
        sig: params.get("sig").cloned(),
        exp,
    })
}
