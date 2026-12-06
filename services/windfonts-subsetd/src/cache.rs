use bytes::Bytes;
use parking_lot::Mutex;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::Notify;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheHitKind {
    Hit { coalesced: bool },
    Miss,
}

impl CacheHitKind {
    pub fn header_value(&self) -> &'static str {
        match self {
            Self::Hit { .. } => "HIT",
            Self::Miss => "MISS",
        }
    }
}

struct MemEntry {
    data: Bytes,
    seq: u64,
}

struct LruMemStore {
    entries: HashMap<String, MemEntry>,
    order: BTreeMap<u64, String>,
    next_seq: u64,
    used_bytes: usize,
    max_bytes: usize,
    max_entries: usize,
}

impl LruMemStore {
    fn new(max_bytes: usize, max_entries: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: BTreeMap::new(),
            next_seq: 1,
            used_bytes: 0,
            max_bytes,
            max_entries,
        }
    }

    fn get(&mut self, key: &str) -> Option<Bytes> {
        let entry = self.entries.get_mut(key)?;
        self.order.remove(&entry.seq);
        let seq = self.next_seq;
        self.next_seq += 1;
        entry.seq = seq;
        let data = entry.data.clone();
        self.order.insert(seq, key.to_string());
        Some(data)
    }

    fn insert(&mut self, key: String, data: Bytes) {
        let len = data.len();
        if self.max_entries == 0 || self.max_bytes == 0 || len > self.max_bytes {
            return;
        }
        if let Some(old) = self.entries.remove(&key) {
            self.order.remove(&old.seq);
            self.used_bytes = self.used_bytes.saturating_sub(old.data.len());
        }
        while !self.order.is_empty()
            && (self.entries.len() >= self.max_entries || self.used_bytes + len > self.max_bytes)
        {
            let Some((_, oldest_key)) = self.order.pop_first() else {
                break;
            };
            if let Some(evicted) = self.entries.remove(&oldest_key) {
                self.used_bytes = self.used_bytes.saturating_sub(evicted.data.len());
            }
        }
        let seq = self.next_seq;
        self.next_seq += 1;
        self.used_bytes += len;
        self.order.insert(seq, key.clone());
        self.entries.insert(key, MemEntry { data, seq });
    }
}

struct DiskEntry {
    bytes: u64,
    seq: u64,
}

struct DiskStore {
    dir: PathBuf,
    max_bytes: u64,
    nonce: AtomicU64,
    inner: Mutex<(HashMap<String, DiskEntry>, BTreeMap<u64, String>, u64, u64)>,
}

impl DiskStore {
    fn new(dir: PathBuf, max_bytes: u64) -> Result<Self, String> {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("failed to create disk cache dir '{}': {e}", dir.display()))?;
        let mut entries = HashMap::new();
        let mut order = BTreeMap::new();
        let mut seq = 1u64;
        let mut used = 0u64;
        if let Ok(read_dir) = fs::read_dir(&dir) {
            for item in read_dir.flatten() {
                let path = item.path();
                if path.extension().and_then(|s| s.to_str()) != Some("woff2") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                if stem.len() == 64 && stem.bytes().all(|b| b.is_ascii_hexdigit()) {
                    if let Ok(meta) = item.metadata() {
                        let sz = meta.len();
                        entries.insert(stem.to_string(), DiskEntry { bytes: sz, seq });
                        order.insert(seq, stem.to_string());
                        seq += 1;
                        used += sz;
                    }
                }
            }
        }
        let store = Self {
            dir,
            max_bytes,
            nonce: AtomicU64::new(1),
            inner: Mutex::new((entries, order, seq, used)),
        };
        store.enforce_quota();
        Ok(store)
    }

    fn enforce_quota(&self) {
        let mut guard = self.inner.lock();
        while guard.3 > self.max_bytes && !guard.1.is_empty() {
            let Some((_, oldest_key)) = guard.1.pop_first() else {
                break;
            };
            if let Some(removed) = guard.0.remove(&oldest_key) {
                guard.3 = guard.3.saturating_sub(removed.bytes);
                let _ = fs::remove_file(self.dir.join(format!("{oldest_key}.woff2")));
            }
        }
    }

    fn read(&self, key: &str) -> Option<Bytes> {
        let path = self.dir.join(format!("{key}.woff2"));
        let raw = fs::read(&path).ok()?;
        let mut guard = self.inner.lock();
        let next_seq = guard.2;
        if let Some(entry) = guard.0.get_mut(key) {
            let old_seq = entry.seq;
            entry.seq = next_seq;
            guard.1.remove(&old_seq);
            guard.1.insert(next_seq, key.to_string());
            guard.2 = next_seq + 1;
        }
        Some(Bytes::from(raw))
    }

    fn write(&self, key: &str, data: &[u8]) {
        let sz = data.len() as u64;
        if self.max_bytes == 0 || sz > self.max_bytes {
            return;
        }
        let id = self.nonce.fetch_add(1, Ordering::Relaxed);
        let tmp_path = self.dir.join(format!("{key}.tmp.{id}"));
        let dst_path = self.dir.join(format!("{key}.woff2"));
        if fs::write(&tmp_path, data).is_err() {
            let _ = fs::remove_file(&tmp_path);
            return;
        }
        if fs::rename(&tmp_path, &dst_path).is_err() {
            let _ = fs::remove_file(&tmp_path);
            return;
        }
        {
            let mut guard = self.inner.lock();
            if let Some(old) = guard.0.remove(key) {
                guard.1.remove(&old.seq);
                guard.3 = guard.3.saturating_sub(old.bytes);
            }
            let seq = guard.2;
            guard.2 += 1;
            guard.3 += sz;
            guard.1.insert(seq, key.to_string());
            guard.0.insert(key.to_string(), DiskEntry { bytes: sz, seq });
        }
        self.enforce_quota();
    }

    fn used_bytes(&self) -> u64 {
        self.inner.lock().3
    }
}

struct InflightSlot {
    result: Mutex<Option<Result<Bytes, String>>>,
    notify: Notify,
}

pub struct TwoTierCache {
    mem: Mutex<LruMemStore>,
    disk: Option<DiskStore>,
    inflight: Mutex<HashMap<String, Arc<InflightSlot>>>,
}

struct InflightCleanup<'a> {
    cache: &'a TwoTierCache,
    key: String,
    slot: Arc<InflightSlot>,
    completed: bool,
}

impl Drop for InflightCleanup<'_> {
    fn drop(&mut self) {
        if !self.completed {
            *self.slot.result.lock() = Some(Err("single-flight leader cancelled".to_string()));
            self.cache.inflight.lock().remove(&self.key);
            self.slot.notify.notify_waiters();
        }
    }
}

impl TwoTierCache {
    pub fn new(
        mem_max_bytes: usize,
        mem_max_entries: usize,
        disk_dir: Option<PathBuf>,
        disk_max_bytes: u64,
    ) -> Result<Self, String> {
        let disk = match disk_dir {
            Some(dir) => Some(DiskStore::new(dir, disk_max_bytes)?),
            None => None,
        };
        Ok(Self {
            mem: Mutex::new(LruMemStore::new(mem_max_bytes, mem_max_entries)),
            disk,
            inflight: Mutex::new(HashMap::new()),
        })
    }

    pub fn stats(&self) -> (usize, usize, u64) {
        let mem = self.mem.lock();
        let disk_bytes = self.disk.as_ref().map(|d| d.used_bytes()).unwrap_or(0);
        (mem.entries.len(), mem.used_bytes, disk_bytes)
    }

    pub async fn get_or_try_init<F, Fut>(
        &self,
        key: &str,
        compute: F,
    ) -> Result<(Bytes, CacheHitKind), String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Bytes, String>>,
    {
        if let Some(bytes) = self.mem.lock().get(key) {
            return Ok((bytes, CacheHitKind::Hit { coalesced: false }));
        }
        if let Some(ref disk) = self.disk {
            if let Some(bytes) = disk.read(key) {
                self.mem.lock().insert(key.to_string(), bytes.clone());
                return Ok((bytes, CacheHitKind::Hit { coalesced: false }));
            }
        }

        let (slot, is_leader) = {
            let mut inflight = self.inflight.lock();
            if let Some(bytes) = self.mem.lock().get(key) {
                return Ok((bytes, CacheHitKind::Hit { coalesced: false }));
            }
            if let Some(existing) = inflight.get(key) {
                (existing.clone(), false)
            } else {
                let created = Arc::new(InflightSlot {
                    result: Mutex::new(None),
                    notify: Notify::new(),
                });
                inflight.insert(key.to_string(), created.clone());
                (created, true)
            }
        };

        if !is_leader {
            let notified = slot.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(done) = slot.result.lock().clone() {
                return done.map(|b| (b, CacheHitKind::Hit { coalesced: true }));
            }
            notified.await;
            let res = slot
                .result
                .lock()
                .clone()
                .unwrap_or_else(|| Err("single-flight result missing".to_string()));
            return res.map(|b| (b, CacheHitKind::Hit { coalesced: true }));
        }

        let mut guard = InflightCleanup {
            cache: self,
            key: key.to_string(),
            slot: slot.clone(),
            completed: false,
        };

        let computed = compute().await;
        if let Ok(ref bytes) = computed {
            self.mem.lock().insert(key.to_string(), bytes.clone());
            if let Some(ref disk) = self.disk {
                disk.write(key, bytes);
            }
        }

        *slot.result.lock() = Some(computed.clone());
        self.inflight.lock().remove(key);
        guard.completed = true;
        slot.notify.notify_waiters();

        computed.map(|b| (b, CacheHitKind::Miss))
    }
}
