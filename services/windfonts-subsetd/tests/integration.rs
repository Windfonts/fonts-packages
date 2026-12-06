use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use tempfile::TempDir;
use tower::ServiceExt;
use windfonts_subsetd::auth::{compute_hmac_hex, unix_now, IpRateLimiter};
use windfonts_subsetd::cache::TwoTierCache;
use windfonts_subsetd::canonical::canonicalize_text;
use windfonts_subsetd::config::{load_catalog, FontSpec, ServerConfig};
use windfonts_subsetd::metrics::Metrics;
use windfonts_subsetd::routes::{build_router, AppState};
use windfonts_subsetd::subsetter::{inspect_woff2, FontEngine, OFL_NAME_IDS};

const FONTS_ROOT: &str = "/Users/feibisi-studio/Projects/fonts-packages/fonts";
const SECRET: &[u8] = b"lane-b-integration-hmac-secret-2026";

fn real_catalog(preload: bool) -> HashMap<String, FontSpec> {
    let base = PathBuf::from(FONTS_ROOT);
    let mut map = HashMap::new();
    for (id, rel, fam) in [
        ("Syhtcjk", "Syhtcjk/Regular.ttf", "wenfeng-syhtcjk"),
        ("syhtcn", "syhtcn/SourceHanSansCN-Regular.otf", "wenfeng-syhtcn"),
        ("Ddjbt", "Ddjbt/Regular.ttf", "wenfeng-ddjbt"),
    ] {
        map.insert(
            id.to_string(),
            FontSpec {
                font_id: id.to_string(),
                source_path: base.join(rel),
                default_family: fam.to_string(),
                preload,
            },
        );
    }
    map
}

fn make_state(
    hmac_secret: Option<Vec<u8>>,
    rps: f64,
    burst: f64,
    disk_dir: Option<PathBuf>,
) -> AppState {
    let mut config = ServerConfig::default();
    config.hmac_secret = hmac_secret;
    config.rate_limit_rps = rps;
    config.rate_limit_burst = burst;
    config.disk_cache_dir = disk_dir.clone();

    let engine = Arc::new(FontEngine::new(real_catalog(false), 8, 6).expect("engine init"));
    let cache = Arc::new(
        TwoTierCache::new(64 * 1024 * 1024, 512, disk_dir, 64 * 1024 * 1024).expect("cache init"),
    );
    let limiter = Arc::new(IpRateLimiter::new(rps, burst));
    let metrics = Arc::new(Metrics::new());

    AppState {
        config,
        engine,
        cache,
        limiter,
        metrics,
    }
}

async fn send_get(app: &axum::Router, uri: &str, ip: &str) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
    let req = Request::builder()
        .method("GET")
        .uri(uri)
        .header("x-real-ip", ip)
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes().to_vec();
    (status, headers, bytes)
}

#[tokio::test]
async fn canonical_order_hit_headers_and_ofl_tables() {
    let tmp = TempDir::new().unwrap();
    let state = make_state(None, 200.0, 200.0, Some(tmp.path().to_path_buf()));
    let app = build_router(state.clone());

    let uri_1 = format!(
        "/subset/Syhtcjk.woff2?text={}",
        urlencoding::encode("文风字体，边缘子集！（2026）")
    );
    let (st1, h1, b1) = send_get(&app, &uri_1, "198.51.100.1").await;
    assert_eq!(st1, StatusCode::OK);
    assert_eq!(h1.get("content-type").unwrap(), "font/woff2");
    assert_eq!(
        h1.get("cache-control").unwrap(),
        "public, max-age=31536000, immutable"
    );
    assert_eq!(h1.get("access-control-allow-origin").unwrap(), "*");
    assert_eq!(h1.get("x-subset-cache").unwrap(), "MISS");

    let info_ttf = inspect_woff2(&b1).expect("valid wOF2 from Syhtcjk");
    for nid in OFL_NAME_IDS {
        assert!(
            info_ttf.name_ids.contains(&(nid as u16)),
            "Syhtcjk missing OFL nameID {nid}"
        );
    }
    assert!(info_ttf.layout_features.contains("palt"));
    assert!(!info_ttf.layout_features.contains("vert"));

    // Reordered + duplicated + control chars must hit the exact same cached object
    let uri_2 = format!(
        "/subset/Syhtcjk.woff2?text={}",
        urlencoding::encode("\n（6202）！集子缘边，体字风文文风\t")
    );
    let (st2, h2, b2) = send_get(&app, &uri_2, "198.51.100.1").await;
    assert_eq!(st2, StatusCode::OK);
    assert_eq!(h2.get("x-subset-cache").unwrap(), "HIT");
    assert_eq!(h1.get("etag").unwrap(), h2.get("etag").unwrap());
    assert_eq!(b1, b2);
    assert_eq!(state.metrics.subset_executions(), 1);

    // Test OTF CFF font syhtcn + vertical=1 OpenType features
    let uri_otf_v = format!(
        "/subset/syhtcn.woff2?text={}&vertical=1",
        urlencoding::encode("古籍竖排标点测试：《文风》！（甲子）")
    );
    let (st3, _h3, b3) = send_get(&app, &uri_otf_v, "198.51.100.1").await;
    assert_eq!(st3, StatusCode::OK);
    let info_otf = inspect_woff2(&b3).expect("valid wOF2 from syhtcn OTF");
    for nid in OFL_NAME_IDS {
        assert!(
            info_otf.name_ids.contains(&(nid as u16)),
            "syhtcn missing OFL nameID {nid}"
        );
    }
    assert!(info_otf.layout_features.contains("palt"));
    assert!(info_otf.layout_features.contains("vert"));
    assert!(info_otf.layout_features.contains("vrt2"));
}

#[tokio::test]
async fn enforces_char_limit_hmac_php_interop_ratelimit_and_traversal() {
    let state = make_state(Some(SECRET.to_vec()), 2.0, 4.0, None);
    let app = build_router(state.clone());

    // 1. > 300 unique chars -> 400 Bad Request
    let over_300: String = (0x4E00..0x4E00 + 305).filter_map(char::from_u32).collect();
    let (st_400, _, body_400) = send_get(
        &app,
        &format!("/subset/syhtcn.woff2?text={}", urlencoding::encode(&over_300)),
        "203.0.113.10",
    )
    .await;
    assert_eq!(st_400, StatusCode::BAD_REQUEST);
    let err_json: serde_json::Value = serde_json::from_slice(&body_400).unwrap();
    assert_eq!(err_json["fallback"], "static_slices");

    // 2. Missing / invalid / expired HMAC -> 403 Forbidden
    let sample = "标题精准子集签名互操作测试2026";
    let can = canonicalize_text("syhtcn", sample, false, 300).unwrap();
    let future_exp = unix_now() + 600;
    let valid_sig = compute_hmac_hex(SECRET, "syhtcn", &can.sorted_hex, Some(future_exp));

    let (st_nosig, _, _) = send_get(
        &app,
        &format!("/subset/syhtcn.woff2?text={}", urlencoding::encode(sample)),
        "203.0.113.11",
    )
    .await;
    assert_eq!(st_nosig, StatusCode::FORBIDDEN);

    let expired_exp = 1_700_000_000u64;
    let expired_sig = compute_hmac_hex(SECRET, "syhtcn", &can.sorted_hex, Some(expired_exp));
    let (st_exp, _, _) = send_get(
        &app,
        &format!(
            "/subset/syhtcn.woff2?text={}&sig={expired_sig}&exp={expired_exp}",
            urlencoding::encode(sample)
        ),
        "203.0.113.11",
    )
    .await;
    assert_eq!(st_exp, StatusCode::FORBIDDEN);

    // Optional live PHP hash_hmac cross-verification if php CLI exists
    if let Ok(out) = Command::new("php")
        .arg("-r")
        .arg(format!(
            "echo hash_hmac('sha256', 'syhtcn|{}|{}', '{}');",
            can.sorted_hex,
            future_exp,
            std::str::from_utf8(SECRET).unwrap()
        ))
        .output()
    {
        if out.status.success() {
            let php_sig = String::from_utf8_lossy(&out.stdout).trim().to_string();
            assert_eq!(php_sig, valid_sig, "Rust HMAC must match PHP hash_hmac 100%");
        }
    }

    let (st_ok, _, _) = send_get(
        &app,
        &format!(
            "/subset/syhtcn.woff2?text={}&sig={valid_sig}&exp={future_exp}",
            urlencoding::encode(sample)
        ),
        "203.0.113.11",
    )
    .await;
    assert_eq!(st_ok, StatusCode::OK);

    // 3. CSS endpoint + healthz + metrics
    let (st_css, _, css_bytes) = send_get(
        &app,
        &format!(
            "/subset/syhtcn/css?text={}&family=wenfeng-syhtcn&sig={valid_sig}&exp={future_exp}",
            urlencoding::encode(sample)
        ),
        "203.0.113.12",
    )
    .await;
    assert_eq!(st_css, StatusCode::OK);
    let css_str = String::from_utf8(css_bytes).unwrap();
    assert!(css_str.contains("@font-face"));
    assert!(css_str.contains("font-display:swap"));
    assert!(css_str.contains("unicode-range:"));

    // 4. Path traversal & unknown font
    for bad_uri in [
        "/subset/..%2fetc%2fpasswd.woff2?text=a",
        "/subset/bad..id.woff2?text=a",
        "/subset/bad%5cid.woff2?text=a",
    ] {
        let (st_bad, _, _) = send_get(&app, bad_uri, "203.0.113.13").await;
        assert_eq!(st_bad, StatusCode::BAD_REQUEST);
    }
    let (st_404, _, _) = send_get(&app, "/subset/UnknownFont.woff2?text=a", "203.0.113.13").await;
    assert_eq!(st_404, StatusCode::NOT_FOUND);

    // 5. Catalog file traversal rejection
    let tmp = TempDir::new().unwrap();
    let bad_cat = tmp.path().join("bad_catalog.json");
    std::fs::write(
        &bad_cat,
        r#"{"base_dir":"/tmp","fonts":{"Evil":"../etc/passwd"}}"#,
    )
    .unwrap();
    assert!(load_catalog(&bad_cat).is_err());

    // 6. Rate limiting (burst = 4) -> 5th immediate request from same IP returns 429
    let rl_ip = "203.0.113.99";
    let mut saw_429 = false;
    for _ in 0..6 {
        let (st, hdrs, _) = send_get(
            &app,
            &format!(
                "/subset/syhtcn.woff2?text={}&sig={valid_sig}&exp={future_exp}",
                urlencoding::encode(sample)
            ),
            rl_ip,
        )
        .await;
        if st == StatusCode::TOO_MANY_REQUESTS {
            assert!(hdrs.contains_key("retry-after"));
            saw_429 = true;
            break;
        }
    }
    assert!(saw_429, "expected 429 after exhausting token bucket burst");
}

#[tokio::test]
async fn singleflight_coalesces_concurrent_cold_misses() {
    let state = make_state(None, 500.0, 500.0, None);
    let app = build_router(state.clone());
    let barrier = Arc::new(tokio::sync::Barrier::new(24));

    let mut handles = Vec::new();
    for i in 0..24 {
        let router = app.clone();
        let bar = barrier.clone();
        handles.push(tokio::spawn(async move {
            let text = if i % 2 == 0 {
                "并发单飞防击穿压测样本：风雅颂礼乐射御书数"
            } else {
                "数书御射乐礼颂雅风：本样测压穿击防飞单发并"
            };
            let uri = format!("/subset/Syhtcjk.woff2?text={}", urlencoding::encode(text));
            bar.wait().await;
            send_get(&router, &uri, &format!("192.0.2.{}", i + 1)).await
        }));
    }

    let mut first_body: Option<Vec<u8>> = None;
    for h in handles {
        let (st, _, body) = h.await.unwrap();
        assert_eq!(st, StatusCode::OK);
        if let Some(ref expected) = first_body {
            assert_eq!(expected, &body);
        } else {
            first_body = Some(body);
        }
    }

    assert_eq!(
        state.metrics.subset_executions(),
        1,
        "24 concurrent cold requests for same canonical set must trigger only 1 subset execution"
    );
    assert!(state.metrics.singleflight_coalesced() >= 1);

    let (st_h, _, _) = send_get(&app, "/healthz", "127.0.0.1").await;
    assert_eq!(st_h, StatusCode::OK);
    let (st_m, _, m_bytes) = send_get(&app, "/metrics", "127.0.0.1").await;
    assert_eq!(st_m, StatusCode::OK);
    let m_text = String::from_utf8(m_bytes).unwrap();
    assert!(m_text.contains("windfonts_subsetd_subset_executions_total 1"));
}
