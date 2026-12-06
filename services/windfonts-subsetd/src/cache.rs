use crate::disk_cache::DiskStore;
use bytes::Bytes;
use parking_lot::Mutex;
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Notify;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheHitKind {
    MemoryHit,
    DiskHit,
    CoalescedHit,
    Miss,
}

impl CacheHitKind {
    pub fn header_value(&self) -> &'static str {
        match self {
            Self::MemoryHit | Self::DiskHit | Self::CoalescedHit => "HIT",
            Self::Miss => "MISS",
        }
    }

    pub fn is_coalesced(&self) -> bool {
        matches!(self, Self::CoalescedHit)
    }

    pub fn is_disk_hit(&self) -> bool {
        matches!(self, Self::DiskHit)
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

    pub fn disk_entries(&self) -> usize {
        self.disk.as_ref().map(|d| d.entry_count()).unwrap_or(0)
    }

    pub fn disk_evictions_total(&self) -> u64 {
        self.disk.as_ref().map(|d| d.evictions_total()).unwrap_or(0)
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
            return Ok((bytes, CacheHitKind::MemoryHit));
        }
        if let Some(ref disk) = self.disk {
            if let Some(bytes) = disk.read(key) {
                self.mem.lock().insert(key.to_string(), bytes.clone());
                return Ok((bytes, CacheHitKind::DiskHit));
            }
        }

        let (slot, is_leader) = {
            let mut inflight = self.inflight.lock();
            if let Some(bytes) = self.mem.lock().get(key) {
                return Ok((bytes, CacheHitKind::MemoryHit));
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
                return done.map(|b| (b, CacheHitKind::CoalescedHit));
            }
            notified.await;
            let res = slot
                .result
                .lock()
                .clone()
                .unwrap_or_else(|| Err("single-flight result missing".to_string()));
            return res.map(|b| (b, CacheHitKind::CoalescedHit));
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
