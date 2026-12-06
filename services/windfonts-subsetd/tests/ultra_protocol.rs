use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use http_body_util::BodyExt;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tempfile::TempDir;
use tower::ServiceExt;
use windfonts_subsetd::auth::IpRateLimiter;
use windfonts_subsetd::cache::TwoTierCache;
use windfonts_subsetd::config::{FontSpec, ServerConfig, DEFAULT_WOFF2_QUALITY};
use windfonts_subsetd::metrics::Metrics;
use windfonts_subsetd::routes::{build_router, AppState};
use windfonts_subsetd::subsetter::{inspect_woff2, FontEngine};

const FONTS_ROOT: &str = "/Users/feibisi-studio/Projects/fonts-packages/fonts";

fn catalog_subset() -> HashMap<String, FontSpec> {
    let base = PathBuf::from(FONTS_ROOT);
    let mut map = HashMap::new();
    for (id, rel, fam) in [
        ("syhtcn", "syhtcn/SourceHanSansCN-Regular.otf", "wenfeng-syhtcn"),
        ("Ddjbt", "Ddjbt/Regular.ttf", "wenfeng-ddjbt"),
    ] {
        map.insert(
            id.to_string(),
            FontSpec {
                font_id: id.to_string(),
                source_path: base.join(rel),
                default_family: fam.to_string(),
                preload: false,
            },
        );
    }
    map
}

fn build_state(disk_dir: Option<PathBuf>, disk_max_bytes: u64, mem_max_bytes: usize) -> AppState {
    let mut config = ServerConfig::default();
    config.hmac_secret = None;
    config.rate_limit_rps = 200.0;
    config.rate_limit_burst = 200.0;
    config.disk_cache_dir = disk_dir.clone();
    config.disk_cache_max_bytes = disk_max_bytes;

    let engine = Arc::new(
        FontEngine::new(catalog_subset(), 8, config.woff2_quality).expect("engine init"),
    );
    let cache = Arc::new(
        TwoTierCache::new(mem_max_bytes, 256, disk_dir, disk_max_bytes).expect("cache init"),
    );
    AppState {
        config,
        engine,
        cache,
        limiter: Arc::new(IpRateLimiter::new(200.0, 200.0)),
        metrics: Arc::new(Metrics::new()),
    }
}

async fn send_req(
    app: &axum::Router,
    method: &str,
    uri: &str,
    inm: Option<&str>,
) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("x-real-ip", "127.0.0.1");
    if let Some(tag) = inm {
        builder = builder.header(header::IF_NONE_MATCH, tag);
    }
    let resp = app
        .clone()
        .oneshot(builder.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let body = resp.into_body().collect().await.unwrap().to_bytes().to_vec();
    (status, headers, body)
}

#[tokio::test]
async fn pareto_default_quality_headers_head_etag_304_and_metrics() {
    assert_eq!(DEFAULT_WOFF2_QUALITY, 9);
    let tmp = TempDir::new().unwrap();
    let state = build_state(Some(tmp.path().to_path_buf()), 32 * 1024 * 1024, 32 * 1024 * 1024);
    let app = build_router(state);

    let text = urlencoding::encode("文风字体精准子集测试0123456789，。！");
    let woff_uri = format!("/subset/syhtcn.woff2?text={text}");

    let (st, hdrs, body) = send_req(&app, "GET", &woff_uri, None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(body.starts_with(b"wOF2"));
    assert_eq!(hdrs.get("timing-allow-origin").unwrap(), "*");
    assert_eq!(hdrs.get("cross-origin-resource-policy").unwrap(), "cross-origin");
    assert_eq!(hdrs.get(header::ACCESS_CONTROL_MAX_AGE).unwrap(), "86400");
    let etag = hdrs.get(header::ETAG).unwrap().to_str().unwrap().to_string();
    assert!(etag.starts_with('"') && etag.ends_with('"'));

    // Strong and weak If-None-Match must return 304 with empty body
    let (st304, _, b304) = send_req(&app, "GET", &woff_uri, Some(&etag)).await;
    assert_eq!(st304, StatusCode::NOT_MODIFIED);
    assert!(b304.is_empty());

    let weak = format!("W/{etag}");
    let (st304w, _, b304w) = send_req(&app, "GET", &woff_uri, Some(&weak)).await;
    assert_eq!(st304w, StatusCode::NOT_MODIFIED);
    assert!(b304w.is_empty());

    // HEAD returns 200, matching Content-Length, and zero body
    let (sth, hdrsh, bodyh) = send_req(&app, "HEAD", &woff_uri, None).await;
    assert_eq!(sth, StatusCode::OK);
    assert!(bodyh.is_empty());
    assert_eq!(
        hdrsh.get(header::CONTENT_LENGTH).unwrap().to_str().unwrap(),
        body.len().to_string()
    );

    // CSS endpoint also supports strong ETag and 304
    let css_uri = format!("/subset/syhtcn/css?text={text}");
    let (cst, chdrs, cbody) = send_req(&app, "GET", &css_uri, None).await;
    assert_eq!(cst, StatusCode::OK);
    assert!(!cbody.is_empty());
    let cetag = chdrs.get(header::ETAG).unwrap().to_str().unwrap().to_string();
    let (cst304, _, cb304) = send_req(&app, "GET", &css_uri, Some(&cetag)).await;
    assert_eq!(cst304, StatusCode::NOT_MODIFIED);
    assert!(cb304.is_empty());

    // OpenType layout inspection: horizontal preserves core layout tables; vertical preserves vert/vrt2
    let insp = inspect_woff2(&body).expect("valid woff2");
    assert!(insp.tables.contains("GSUB") || insp.tables.contains("GPOS"));
    let v_uri = format!("/subset/syhtcn.woff2?text={text}&vertical=1");
    let (vst, _, vbody) = send_req(&app, "GET", &v_uri, None).await;
    assert_eq!(vst, StatusCode::OK);
    let vinsp = inspect_woff2(&vbody).expect("valid vertical woff2");
    assert!(
        vinsp.layout_features.contains("vert") || vinsp.layout_features.contains("vrt2"),
        "vertical subset must retain vert/vrt2 features, got {:?}",
        vinsp.layout_features
    );

    // Prometheus metrics expose latency histogram buckets and 304/disk counters
    let (mst, _, mbody) = send_req(&app, "GET", "/metrics", None).await;
    assert_eq!(mst, StatusCode::OK);
    let mtext = String::from_utf8(mbody).unwrap();
    assert!(mtext.contains("windfonts_subsetd_subset_duration_ms_bucket"));
    assert!(mtext.contains("windfonts_subsetd_http_request_duration_ms_bucket"));
    assert!(mtext.contains("windfonts_subsetd_not_modified_total"));
}

#[tokio::test]
async fn disk_cache_survives_restart_and_enforces_lru_cap() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().to_path_buf();

    // First process populates disk cache
    {
        let state = build_state(Some(dir.clone()), 64 * 1024, 64 * 1024);
        let app = build_router(state);
        let t1 = urlencoding::encode("文风重启磁盘命中测试一二三四五");
        let (st1, hdr1, _) = send_req(&app, "GET", &format!("/subset/Ddjbt.woff2?text={t1}"), None).await;
        assert_eq!(st1, StatusCode::OK);
        assert_eq!(hdr1.get("x-subset-cache").unwrap(), "MISS");
    }

    // Fresh process with empty memory cache must serve DISK HIT
    {
        let state = build_state(Some(dir.clone()), 64 * 1024, 64 * 1024);
        let app = build_router(state.clone());
        let t1 = urlencoding::encode("文风重启磁盘命中测试一二三四五");
        let (st2, hdr2, body2) = send_req(&app, "GET", &format!("/subset/Ddjbt.woff2?text={t1}"), None).await;
        assert_eq!(st2, StatusCode::OK);
        assert!(body2.starts_with(b"wOF2"));
        assert!(
            hdr2.get("x-subset-cache").unwrap().to_str().unwrap().contains("HIT"),
            "expected disk hit after restart, got {:?}",
            hdr2.get("x-subset-cache")
        );
        assert!(state.metrics.disk_cache_hits() >= 1);

        // Write multiple distinct subsets to trigger bounded disk LRU eviction under 64 KB cap
        for idx in 0..8 {
            let raw = format!("淘汰测试样本编号{idx}春江潮水连海平海上明月共潮生");
            let txt = urlencoding::encode(&raw);
            let (st, _, _) = send_req(&app, "GET", &format!("/subset/Ddjbt.woff2?text={txt}"), None).await;
            assert_eq!(st, StatusCode::OK);
        }
        let (_, _, disk_bytes) = state.cache.stats();
        assert!(
            disk_bytes <= 64 * 1024,
            "disk cache exceeded 64 KiB cap: {disk_bytes} B"
        );
    }
}
