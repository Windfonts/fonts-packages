use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use axum::Router;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::future::Future;
use std::net::SocketAddr;
use std::time::Duration;

const CACHE_IMMUTABLE: &str = "public, max-age=31536000, immutable";
const ALLOW_METHODS: &str = "GET, HEAD, OPTIONS";
const ALLOW_HEADERS: &str = "If-None-Match, Origin, Accept, Range";
const EXPOSE_HEADERS: &str =
    "ETag, Content-Length, X-Subset-Cache, X-Subset-Chars, X-Subset-Ms, Retry-After";

pub async fn serve_with_graceful_shutdown<F>(
    listener: tokio::net::TcpListener,
    app: Router,
    signal: F,
    drain_timeout: Duration,
) -> Result<(), std::io::Error>
where
    F: Future<Output = ()> + Send + 'static,
{
    let (tx, mut rx_serve) = tokio::sync::watch::channel(false);
    let mut rx_deadline = rx_serve.clone();

    tokio::spawn(async move {
        signal.await;
        tracing::info!("shutdown signal received; draining in-flight requests");
        let _ = tx.send(true);
    });

    let serve_fut = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = rx_serve.changed().await;
    });

    let deadline_fut = async move {
        let _ = rx_deadline.changed().await;
        tokio::time::sleep(drain_timeout).await;
    };

    tokio::select! {
        res = serve_fut => {
            tracing::info!("graceful shutdown complete");
            res
        }
        _ = deadline_fut => {
            tracing::warn!(timeout_secs = drain_timeout.as_secs(), "graceful drain deadline reached; forcing exit");
            Ok(())
        }
    }
}

pub fn compute_strong_etag(payload: &[u8]) -> String {
    let digest = Sha256::digest(payload);
    let hex_str = hex::encode(digest);
    format!("\"{}\"", &hex_str[..16])
}

pub fn if_none_match_matches(headers: &HeaderMap, current_etag: &str) -> bool {
    let target = strip_weak_prefix(current_etag.trim());
    if !is_quoted_etag(target) {
        return false;
    }

    for val in headers.get_all(header::IF_NONE_MATCH) {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        for token in raw.split(',') {
            let trimmed = token.trim();
            if trimmed == "*" {
                return true;
            }
            let candidate = strip_weak_prefix(trimmed);
            if is_quoted_etag(candidate) && candidate == target {
                return true;
            }
        }
    }
    false
}

#[inline]
fn strip_weak_prefix(tag: &str) -> &str {
    tag.strip_prefix("W/")
        .or_else(|| tag.strip_prefix("w/"))
        .unwrap_or(tag)
}

#[inline]
fn is_quoted_etag(tag: &str) -> bool {
    tag.len() >= 2 && tag.starts_with('"') && tag.ends_with('"')
}

fn insert_common_cdn_headers(h: &mut HeaderMap, vary_encoding: bool) {
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    h.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static(ALLOW_METHODS),
    );
    h.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(ALLOW_HEADERS),
    );
    h.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(EXPOSE_HEADERS),
    );
    h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    h.insert("timing-allow-origin", HeaderValue::from_static("*"));
    h.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("cross-origin"),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if vary_encoding {
        h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
}

#[allow(clippy::too_many_arguments)]
pub fn build_subset_ok_response(
    content_type: &'static str,
    etag: &str,
    char_count: usize,
    cache_status: &'static str,
    elapsed_ms: f64,
    payload_len: usize,
    vary_encoding: bool,
    body: Body,
) -> Response {
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    let h = resp.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(CACHE_IMMUTABLE));
    insert_common_cdn_headers(h, vary_encoding);

    if let Ok(v) = HeaderValue::from_str(&payload_len.to_string()) {
        h.insert(header::CONTENT_LENGTH, v);
    }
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

pub fn build_not_modified_response(
    etag: &str,
    char_count: usize,
    elapsed_ms: f64,
    vary_encoding: bool,
) -> Response {
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::NOT_MODIFIED;
    let h = resp.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(CACHE_IMMUTABLE));
    insert_common_cdn_headers(h, vary_encoding);

    if let Ok(v) = HeaderValue::from_str(etag) {
        h.insert(header::ETAG, v);
    }
    if let Ok(v) = HeaderValue::from_str(&char_count.to_string()) {
        h.insert("x-subset-chars", v);
    }
    h.insert("x-subset-cache", HeaderValue::from_static("HIT"));
    if let Ok(v) = HeaderValue::from_str(&format!("{elapsed_ms:.2}")) {
        h.insert("x-subset-ms", v);
    }
    resp
}

pub async fn handle_cors_preflight() -> Response {
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::NO_CONTENT;
    insert_common_cdn_headers(resp.headers_mut(), false);
    resp
}

pub fn json_error(status: StatusCode, code: &str, message: &str) -> Response {
    let body =
        serde_json::to_string(&json!({ "error": code, "message": message })).unwrap_or_default();
    let mut resp = Response::new(Body::from(body));
    *resp.status_mut() = status;
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    insert_common_cdn_headers(h, false);
    resp
}

pub fn json_fallback_error(status: StatusCode, code: &str, message: String, max_chars: usize) -> Response {
    let body = serde_json::to_string(&json!({
        "error": code,
        "message": message,
        "fallback": "static_slices",
        "max_unique_chars": max_chars,
    }))
    .unwrap_or_default();
    let mut resp = Response::new(Body::from(body));
    *resp.status_mut() = status;
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    insert_common_cdn_headers(h, false);
    resp
}

pub fn rate_limit_error(retry_secs: u64) -> Response {
    let body = serde_json::to_string(&json!({
        "error": "rate_limited",
        "message": "rate limit exceeded; fallback to static slices or retry later",
        "retry_after": retry_secs,
    }))
    .unwrap_or_default();
    let mut resp = Response::new(Body::from(body));
    *resp.status_mut() = StatusCode::TOO_MANY_REQUESTS;
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(v) = HeaderValue::from_str(&retry_secs.to_string()) {
        h.insert(header::RETRY_AFTER, v);
    }
    insert_common_cdn_headers(h, false);
    resp
}
