use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;
use windfonts_subsetd::auth::IpRateLimiter;
use windfonts_subsetd::cache::TwoTierCache;
use windfonts_subsetd::config::{load_catalog, ServerConfig};
use windfonts_subsetd::metrics::Metrics;
use windfonts_subsetd::routes::{build_router, serve_with_graceful_shutdown, AppState};
use windfonts_subsetd::subsetter::FontEngine;

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("windfonts_subsetd=info")),
        )
        .init();

    let config = match ServerConfig::from_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("configuration error: {err}");
            return ExitCode::from(2);
        }
    };

    if config.hmac_secret.is_none() {
        warn!("SUBSETD_HMAC_SECRET is unset; running in local development mode without HMAC enforcement");
    }

    let catalog = match load_catalog(&config.catalog_path) {
        Ok(cat) => cat,
        Err(err) => {
            eprintln!("catalog load error: {err}");
            return ExitCode::from(2);
        }
    };

    let engine = match FontEngine::new(catalog, config.worker_concurrency, config.woff2_quality) {
        Ok(eng) => Arc::new(eng),
        Err(err) => {
            eprintln!("font engine initialization error: {err}");
            return ExitCode::from(2);
        }
    };

    let cache = match TwoTierCache::new(
        config.mem_cache_max_bytes,
        config.mem_cache_max_entries,
        config.disk_cache_dir.clone(),
        config.disk_cache_max_bytes,
    ) {
        Ok(c) => Arc::new(c),
        Err(err) => {
            eprintln!("cache initialization error: {err}");
            return ExitCode::from(2);
        }
    };

    let limiter = Arc::new(IpRateLimiter::new(
        config.rate_limit_rps,
        config.rate_limit_burst,
    ));
    let metrics = Arc::new(Metrics::new());

    let bind_addr = config.bind_addr;
    let drain_timeout = Duration::from_secs(config.shutdown_timeout_secs);
    let woff2_quality = config.woff2_quality;
    let state = AppState {
        config,
        engine: engine.clone(),
        cache,
        limiter,
        metrics,
    };

    let app = build_router(state);
    let listener = match TcpListener::bind(bind_addr).await {
        Ok(l) => l,
        Err(err) => {
            eprintln!("failed to bind {bind_addr}: {err}");
            return ExitCode::from(1);
        }
    };

    info!(
        addr = %bind_addr,
        catalog_fonts = engine.catalog_count(),
        preprocessed_fonts = engine.preprocessed_count(),
        woff2_quality = woff2_quality,
        "windfonts-subsetd listening"
    );

    if let Err(err) = serve_with_graceful_shutdown(listener, app, shutdown_signal(), drain_timeout).await {
        eprintln!("server error: {err}");
        return ExitCode::from(1);
    }

    ExitCode::SUCCESS
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut sigterm) => {
                sigterm.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
