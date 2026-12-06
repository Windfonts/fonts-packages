use bytes::Bytes;
use parking_lot::Mutex;
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const MIN_WOFF2_HEADER_BYTES: u64 = 48;

struct DiskEntry {
    bytes: u64,
    seq: u64,
}

struct DiskIndex {
    entries: HashMap<String, DiskEntry>,
    order: BTreeMap<u64, String>,
    next_seq: u64,
    used_bytes: u64,
}

pub struct DiskStore {
    dir: PathBuf,
    max_bytes: u64,
    pid: u32,
    nonce: AtomicU64,
    evictions: AtomicU64,
    inner: Mutex<DiskIndex>,
}

impl DiskStore {
    pub fn new(dir: PathBuf, max_bytes: u64) -> Result<Self, String> {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("failed to create disk cache dir '{}': {e}", dir.display()))?;

        let mut discovered: Vec<(u128, String, u64)> = Vec::new();
        if let Ok(read_dir) = fs::read_dir(&dir) {
            for item in read_dir.flatten() {
                let path = item.path();
                let Some(file_name) = path.file_name().and_then(|s| s.to_str()) else {
                    continue;
                };
                if file_name.contains(".tmp.") || file_name.ends_with(".tmp") {
                    let _ = fs::remove_file(&path);
                    continue;
                }
                if path.extension().and_then(|s| s.to_str()) != Some("woff2") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                if !is_sha256_hex(stem) {
                    continue;
                }
                let Ok(meta) = item.metadata() else {
                    continue;
                };
                if !meta.is_file() || !has_valid_woff2_header(&path, meta.len()) {
                    let _ = fs::remove_file(&path);
                    continue;
                }
                let mtime_ns = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                discovered.push((mtime_ns, stem.to_string(), meta.len()));
            }
        }

        // Sort oldest mtime first so cold restarts preserve true LRU eviction order.
        discovered.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

        let mut entries = HashMap::with_capacity(discovered.len());
        let mut order = BTreeMap::new();
        let mut seq = 1u64;
        let mut used = 0u64;
        for (_, stem, sz) in discovered {
            entries.insert(stem.clone(), DiskEntry { bytes: sz, seq });
            order.insert(seq, stem);
            seq += 1;
            used += sz;
        }

        let store = Self {
            dir,
            max_bytes,
            pid: std::process::id(),
            nonce: AtomicU64::new(1),
            evictions: AtomicU64::new(0),
            inner: Mutex::new(DiskIndex {
                entries,
                order,
                next_seq: seq,
                used_bytes: used,
            }),
        };
        store.enforce_quota();
        Ok(store)
    }

    pub fn enforce_quota(&self) -> u64 {
        let mut to_remove: Vec<PathBuf> = Vec::new();
        {
            let mut guard = self.inner.lock();
            while guard.used_bytes > self.max_bytes && !guard.order.is_empty() {
                let Some((_, oldest_key)) = guard.order.pop_first() else {
                    break;
                };
                if let Some(removed) = guard.entries.remove(&oldest_key) {
                    guard.used_bytes = guard.used_bytes.saturating_sub(removed.bytes);
                    to_remove.push(self.dir.join(format!("{oldest_key}.woff2")));
                }
            }
        }
        let evicted = to_remove.len() as u64;
        for path in to_remove {
            let _ = fs::remove_file(path);
        }
        if evicted > 0 {
            self.evictions.fetch_add(evicted, Ordering::Relaxed);
        }
        evicted
    }

    pub fn read(&self, key: &str) -> Option<Bytes> {
        if !is_sha256_hex(key) {
            return None;
        }
        let path = self.dir.join(format!("{key}.woff2"));
        let raw = fs::read(&path).ok()?;
        if (raw.len() as u64) < MIN_WOFF2_HEADER_BYTES || &raw[..4] != b"wOF2" {
            self.remove_corrupt_entry(key, &path);
            return None;
        }

        // Best-effort mtime refresh so L2 read recency survives daemon restarts.
        if let Ok(file) = fs::OpenOptions::new().write(true).open(&path) {
            let _ = file.set_modified(SystemTime::now());
        }

        let mut guard = self.inner.lock();
        let next_seq = guard.next_seq;
        if let Some(entry) = guard.entries.get_mut(key) {
            let old_seq = entry.seq;
            entry.seq = next_seq;
            guard.order.remove(&old_seq);
            guard.order.insert(next_seq, key.to_string());
            guard.next_seq = next_seq + 1;
        } else {
            let sz = raw.len() as u64;
            guard.entries.insert(
                key.to_string(),
                DiskEntry {
                    bytes: sz,
                    seq: next_seq,
                },
            );
            guard.order.insert(next_seq, key.to_string());
            guard.next_seq = next_seq + 1;
            guard.used_bytes += sz;
            drop(guard);
            self.enforce_quota();
            return Some(Bytes::from(raw));
        }
        Some(Bytes::from(raw))
    }

    pub fn write(&self, key: &str, data: &[u8]) -> u64 {
        let sz = data.len() as u64;
        if !is_sha256_hex(key)
            || self.max_bytes == 0
            || sz > self.max_bytes
            || sz < MIN_WOFF2_HEADER_BYTES
            || &data[..4] != b"wOF2"
        {
            return 0;
        }

        let id = self.nonce.fetch_add(1, Ordering::Relaxed);
        let tmp_path = self.dir.join(format!(".{key}.tmp.{}.{id}", self.pid));
        let dst_path = self.dir.join(format!("{key}.woff2"));

        let write_ok = (|| -> std::io::Result<()> {
            let mut file = File::create(&tmp_path)?;
            file.write_all(data)?;
            file.sync_data()?;
            Ok(())
        })();

        if write_ok.is_err() {
            let _ = fs::remove_file(&tmp_path);
            return 0;
        }
        if fs::rename(&tmp_path, &dst_path).is_err() {
            let _ = fs::remove_file(&tmp_path);
            return 0;
        }

        {
            let mut guard = self.inner.lock();
            if let Some(old) = guard.entries.remove(key) {
                guard.order.remove(&old.seq);
                guard.used_bytes = guard.used_bytes.saturating_sub(old.bytes);
            }
            let seq = guard.next_seq;
            guard.next_seq += 1;
            guard.used_bytes += sz;
            guard.order.insert(seq, key.to_string());
            guard
                .entries
                .insert(key.to_string(), DiskEntry { bytes: sz, seq });
        }
        self.enforce_quota()
    }

    fn remove_corrupt_entry(&self, key: &str, path: &Path) {
        let _ = fs::remove_file(path);
        let mut guard = self.inner.lock();
        if let Some(old) = guard.entries.remove(key) {
            guard.order.remove(&old.seq);
            guard.used_bytes = guard.used_bytes.saturating_sub(old.bytes);
        }
    }

    pub fn used_bytes(&self) -> u64 {
        self.inner.lock().used_bytes
    }

    pub fn entry_count(&self) -> usize {
        self.inner.lock().entries.len()
    }

    pub fn evictions_total(&self) -> u64 {
        self.evictions.load(Ordering::Relaxed)
    }
}

#[inline]
fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn has_valid_woff2_header(path: &Path, len: u64) -> bool {
    if len < MIN_WOFF2_HEADER_BYTES {
        return false;
    }
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let mut magic = [0u8; 4];
    f.read_exact(&mut magic).is_ok() && &magic == b"wOF2"
}
