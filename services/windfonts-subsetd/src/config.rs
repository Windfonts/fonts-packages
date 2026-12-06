use serde::Deserialize;
use std::collections::HashMap;
use std::env;
use std::fs::{self, File};
use std::io::Read;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};

pub const DEFAULT_WOFF2_QUALITY: usize = 9;

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub bind_addr: SocketAddr,
    pub catalog_path: PathBuf,
    pub max_unique_chars: usize,
    pub hmac_secret: Option<Vec<u8>>,
    pub rate_limit_rps: f64,
    pub rate_limit_burst: f64,
    pub mem_cache_max_bytes: usize,
    pub mem_cache_max_entries: usize,
    pub disk_cache_dir: Option<PathBuf>,
    pub disk_cache_max_bytes: u64,
    pub woff2_quality: usize,
    pub worker_concurrency: usize,
    pub shutdown_timeout_secs: u64,
}

impl Default for ServerConfig {
    fn default() -> Self {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 64);
        Self {
            bind_addr: "127.0.0.1:8787".parse().expect("valid default bind addr"),
            catalog_path: PathBuf::from("catalog.example.json"),
            max_unique_chars: 300,
            hmac_secret: None,
            rate_limit_rps: 20.0,
            rate_limit_burst: 40.0,
            mem_cache_max_bytes: 256 * 1024 * 1024,
            mem_cache_max_entries: 4096,
            disk_cache_dir: None,
            disk_cache_max_bytes: 2 * 1024 * 1024 * 1024,
            woff2_quality: DEFAULT_WOFF2_QUALITY,
            worker_concurrency: workers,
            shutdown_timeout_secs: 15,
        }
    }
}

impl ServerConfig {
    pub fn from_env() -> Result<Self, String> {
        let mut cfg = Self::default();

        if let Ok(val) = env::var("SUBSETD_BIND_ADDR") {
            cfg.bind_addr = val
                .parse()
                .map_err(|e| format!("invalid SUBSETD_BIND_ADDR '{val}': {e}"))?;
        }
        if let Ok(val) = env::var("SUBSETD_CATALOG_PATH") {
            if !val.trim().is_empty() {
                cfg.catalog_path = PathBuf::from(val);
            }
        }
        if let Ok(val) = env::var("MAX_UNIQUE_CHARS") {
            let parsed: usize = val
                .parse()
                .map_err(|e| format!("invalid MAX_UNIQUE_CHARS '{val}': {e}"))?;
            if parsed == 0 || parsed > 5000 {
                return Err("MAX_UNIQUE_CHARS must be in 1..=5000".to_string());
            }
            cfg.max_unique_chars = parsed;
        }
        if let Ok(val) = env::var("SUBSETD_HMAC_SECRET") {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                cfg.hmac_secret = Some(trimmed.as_bytes().to_vec());
            }
        }
        if let Ok(val) = env::var("SUBSETD_RATE_LIMIT_RPS") {
            let rps: f64 = val
                .parse()
                .map_err(|e| format!("invalid SUBSETD_RATE_LIMIT_RPS: {e}"))?;
            if rps <= 0.0 {
                return Err("SUBSETD_RATE_LIMIT_RPS must be positive".to_string());
            }
            cfg.rate_limit_rps = rps;
        }
        if let Ok(val) = env::var("SUBSETD_RATE_LIMIT_BURST") {
            let burst: f64 = val
                .parse()
                .map_err(|e| format!("invalid SUBSETD_RATE_LIMIT_BURST: {e}"))?;
            if burst < 1.0 {
                return Err("SUBSETD_RATE_LIMIT_BURST must be >= 1.0".to_string());
            }
            cfg.rate_limit_burst = burst;
        }
        if let Ok(val) = env::var("SUBSETD_MEM_CACHE_MAX_BYTES") {
            cfg.mem_cache_max_bytes = val
                .parse()
                .map_err(|e| format!("invalid SUBSETD_MEM_CACHE_MAX_BYTES: {e}"))?;
        }
        if let Ok(val) = env::var("SUBSETD_MEM_CACHE_MAX_ENTRIES") {
            cfg.mem_cache_max_entries = val
                .parse()
                .map_err(|e| format!("invalid SUBSETD_MEM_CACHE_MAX_ENTRIES: {e}"))?;
        }
        if let Ok(val) = env::var("SUBSETD_DISK_CACHE_DIR") {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                cfg.disk_cache_dir = Some(PathBuf::from(trimmed));
            }
        }
        if let Ok(val) = env::var("SUBSETD_DISK_CACHE_MAX_MB") {
            let mb: u64 = val
                .parse()
                .map_err(|e| format!("invalid SUBSETD_DISK_CACHE_MAX_MB: {e}"))?;
            cfg.disk_cache_max_bytes = mb
                .checked_mul(1024 * 1024)
                .ok_or_else(|| "SUBSETD_DISK_CACHE_MAX_MB overflow".to_string())?;
        }
        if let Ok(val) = env::var("SUBSETD_DISK_CACHE_MAX_BYTES") {
            cfg.disk_cache_max_bytes = val
                .parse()
                .map_err(|e| format!("invalid SUBSETD_DISK_CACHE_MAX_BYTES: {e}"))?;
        }
        if let Ok(val) = env::var("SUBSETD_WOFF2_QUALITY") {
            let q: usize = val
                .parse()
                .map_err(|e| format!("invalid SUBSETD_WOFF2_QUALITY: {e}"))?;
            cfg.woff2_quality = q.clamp(1, 11);
        }
        if let Ok(val) = env::var("SUBSETD_WORKER_CONCURRENCY") {
            let w: usize = val
                .parse()
                .map_err(|e| format!("invalid SUBSETD_WORKER_CONCURRENCY: {e}"))?;
            cfg.worker_concurrency = w.clamp(1, 64);
        }
        if let Ok(val) = env::var("SUBSETD_SHUTDOWN_TIMEOUT_SECS") {
            let secs: u64 = val
                .parse()
                .map_err(|e| format!("invalid SUBSETD_SHUTDOWN_TIMEOUT_SECS: {e}"))?;
            cfg.shutdown_timeout_secs = secs.clamp(1, 300);
        }

        Ok(cfg)
    }
}

#[derive(Debug, Clone)]
pub struct FontSpec {
    pub font_id: String,
    pub source_path: PathBuf,
    pub default_family: String,
    pub preload: bool,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawFontEntry {
    PathOnly(String),
    Detailed {
        path: String,
        #[serde(default)]
        family: Option<String>,
        #[serde(default)]
        preload: bool,
    },
}

#[derive(Debug, Deserialize)]
struct RawCatalogFile {
    #[serde(default)]
    base_dir: Option<String>,
    fonts: HashMap<String, RawFontEntry>,
}

pub fn is_valid_font_id(font_id: &str) -> bool {
    !font_id.is_empty()
        && font_id.len() <= 64
        && font_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn contains_parent_traversal(path: &Path) -> bool {
    path.components()
        .any(|comp| matches!(comp, Component::ParentDir))
}

fn has_valid_sfnt_magic(path: &Path) -> Result<(), String> {
    let mut file = File::open(path).map_err(|e| format!("open '{}': {e}", path.display()))?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic)
        .map_err(|e| format!("read header '{}': {e}", path.display()))?;
    match &magic {
        b"\x00\x01\x00\x00" | b"OTTO" | b"ttcf" | b"true" => Ok(()),
        _ => Err(format!("unsupported font header in '{}'", path.display())),
    }
}

pub fn load_catalog(catalog_path: &Path) -> Result<HashMap<String, FontSpec>, String> {
    let raw_json = fs::read_to_string(catalog_path)
        .map_err(|e| format!("failed to read catalog '{}': {e}", catalog_path.display()))?;
    let parsed: RawCatalogFile = serde_json::from_str(&raw_json)
        .map_err(|e| format!("invalid catalog JSON '{}': {e}", catalog_path.display()))?;

    if parsed.fonts.is_empty() {
        return Err("catalog contains zero fonts".to_string());
    }

    let canonical_base = match parsed.base_dir {
        Some(ref dir) if !dir.trim().is_empty() => Some(
            fs::canonicalize(dir)
                .map_err(|e| format!("failed to resolve catalog base_dir '{dir}': {e}"))?,
        ),
        _ => None,
    };

    let mut out = HashMap::with_capacity(parsed.fonts.len());
    for (font_id, entry) in parsed.fonts {
        if !is_valid_font_id(&font_id) {
            return Err(format!("invalid font_id '{font_id}' in catalog"));
        }
        let (rel_or_abs, family_opt, preload) = match entry {
            RawFontEntry::PathOnly(p) => (p, None, false),
            RawFontEntry::Detailed {
                path,
                family,
                preload,
            } => (path, family, preload),
        };
        let candidate = Path::new(&rel_or_abs);
        if contains_parent_traversal(candidate) {
            return Err(format!(
                "path traversal rejected for font_id '{font_id}': '{rel_or_abs}'"
            ));
        }

        let joined = match (&canonical_base, candidate.is_absolute()) {
            (Some(base), false) => base.join(candidate),
            _ => candidate.to_path_buf(),
        };
        let resolved = fs::canonicalize(&joined).map_err(|e| {
            format!(
                "font file not accessible for '{font_id}' ('{}'): {e}",
                joined.display()
            )
        })?;

        if let Some(ref base) = canonical_base {
            if !resolved.starts_with(base) {
                return Err(format!(
                    "font '{font_id}' escaped base_dir ('{}')",
                    resolved.display()
                ));
            }
        }
        let meta = fs::metadata(&resolved)
            .map_err(|e| format!("stat failed for '{}': {e}", resolved.display()))?;
        if !meta.is_file() {
            return Err(format!("font '{}' is not a regular file", resolved.display()));
        }
        has_valid_sfnt_magic(&resolved)?;

        let default_family = family_opt
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("wenfeng-{}", font_id.to_ascii_lowercase()));

        out.insert(
            font_id.clone(),
            FontSpec {
                font_id,
                source_path: resolved,
                default_family,
                preload,
            },
        );
    }

    Ok(out)
}
