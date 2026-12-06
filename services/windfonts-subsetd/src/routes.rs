use crate::auth::{extract_client_ip, unix_now, verify_hmac_request, IpRateLimiter};
use crate::cache::{CacheHitKind, TwoTierCache};
use crate::canonical::{canonicalize_text, parse_query_map, sanitize_css_family, CanonicalSubset};
use crate::config::{is_valid_font_id, ServerConfig};
use crate::metrics::Metrics;
use crate::subsetter::FontEngine;
use axum::body::Body;
use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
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
        .route("/subset/:font_id/css", get(handle_subset_css))
        .route("/subset/:target", get(handle_subset_woff2))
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
        "status": "ok", "loaded_fonts": state.engine.catalog_count(),
        "preprocessed_fonts": state.engine.preprocessed_count(),
        "cache_entries": entries, "cache_bytes": bytes,
        "disk_cache_bytes": disk_bytes, "hmac_enabled": state.config.hmac_secret.is_some(),
    }))
}

async fn handle_metrics(State(state): State<AppState>) -> Response {
    let (entries, bytes, disk_bytes) = state.cache.stats();
    let body = state.metrics.render_prometheus(state.engine.catalog_count(), entries, bytes, disk_bytes);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")
        .body(Body::from(body))
        .expect("valid metrics response")
}

async fn handle_subset_woff2(
    State(state): State<AppState>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Path(target): Path<String>,
    uri: Uri,
) -> Response {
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

    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|inm| inm.trim() == validated.canonical.etag)
    {
        state.metrics.inc_cache_hit(false);
        return build_subset_headers(
            StatusCode::NOT_MODIFIED,
            "font/woff2",
            &validated.canonical.etag,
            validated.canonical.codepoints.len(),
            "HIT",
            0.01,
            Body::empty(),
        );
    }

    let started = Instant::now();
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
            match hit_kind {
                CacheHitKind::Hit { coalesced } => state.metrics.inc_cache_hit(coalesced),
                CacheHitKind::Miss => state.metrics.inc_cache_miss(),
            }
            build_subset_headers(
                StatusCode::OK,
                "font/woff2",
                &validated.canonical.etag,
                validated.canonical.codepoints.len(),
                hit_kind.header_value(),
                started.elapsed().as_secs_f64() * 1000.0,
                Body::from(woff2_bytes),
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
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Path(font_id): Path<String>,
    uri: Uri,
) -> Response {
    state.metrics.inc_request();
    let started = Instant::now();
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
    build_subset_headers(
        StatusCode::OK,
        "text/css; charset=utf-8",
        &validated.canonical.etag,
        validated.canonical.codepoints.len(),
        "HIT",
        started.elapsed().as_secs_f64() * 1000.0,
        Body::from(css),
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
    let Err(retry_secs) = state.limiter.check(ip) else {
        return Ok(());
    };
    state.metrics.inc_429();
    let body = serde_json::to_string(&json!({
        "error": "rate_limited",
        "message": "rate limit exceeded; fallback to static slices or retry later",
        "retry_after": retry_secs,
    }))
    .unwrap_or_default();
    Err(Response::builder()
        .status(StatusCode::TOO_MANY_REQUESTS)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::RETRY_AFTER, retry_secs.to_string())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from(body))
        .expect("valid 429 response"))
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
            let body = serde_json::to_string(&json!({
                "error": err.code(),
                "message": err.message(),
                "fallback": "static_slices",
                "max_unique_chars": state.config.max_unique_chars,
            }))
            .unwrap_or_default();
            Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(Body::from(body))
                .expect("valid 400 response")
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

fn build_subset_headers(
    status: StatusCode,
    content_type: &'static str,
    etag: &str,
    char_count: usize,
    cache_status: &'static str,
    elapsed_ms: f64,
    body: Body,
) -> Response {
    let mut resp = Response::new(body);
    *resp.status_mut() = status;
    let h = resp.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    if let Ok(v) = HeaderValue::from_str(etag) {
        h.insert(header::ETAG, v);
    }
    if let Ok(v) = HeaderValue::from_str(&char_count.to_string()) {
        h.insert("x-subset-chars", v);
    }
    h.insert("x-subset-cache", HeaderValue::from_static(cache_status));
    if let Ok(v) = HeaderValue::from_str(&format!("{elapsed_ms:.2}")) {
        h.insert("x-subset-ms", v);
    }
    resp
}

fn json_error(status: StatusCode, code: &str, message: &str) -> Response {
    let body = serde_json::to_string(&json!({ "error": code, "message": message })).unwrap_or_default();
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from(body))
        .expect("valid error response")
}
