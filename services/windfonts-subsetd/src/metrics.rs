use crate::cache::CacheHitKind;
use std::fmt::Write;
use std::sync::atomic::{AtomicU64, Ordering};

pub const SUBSET_BUCKETS_MS: [f64; 8] = [1.0, 2.0, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0];
pub const HTTP_BUCKETS_MS: [f64; 10] = [0.25, 0.5, 1.0, 2.0, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0];

pub struct Metrics {
    requests_total: AtomicU64,
    cache_hits_total: AtomicU64,
    mem_cache_hits_total: AtomicU64,
    disk_cache_hits_total: AtomicU64,
    not_modified_total: AtomicU64,
    cache_misses_total: AtomicU64,
    singleflight_coalesced_total: AtomicU64,
    subset_executions_total: AtomicU64,
    status_400_total: AtomicU64,
    status_403_total: AtomicU64,
    status_404_total: AtomicU64,
    status_429_total: AtomicU64,
    status_500_total: AtomicU64,
    subset_duration_us_sum: AtomicU64,
    subset_duration_count: AtomicU64,
    subset_duration_buckets: [AtomicU64; 8],
    http_duration_us_sum: AtomicU64,
    http_duration_count: AtomicU64,
    http_duration_buckets: [AtomicU64; 10],
}

impl Default for Metrics {
    fn default() -> Self {
        Self::new()
    }
}

impl Metrics {
    pub fn new() -> Self {
        Self {
            requests_total: AtomicU64::new(0),
            cache_hits_total: AtomicU64::new(0),
            mem_cache_hits_total: AtomicU64::new(0),
            disk_cache_hits_total: AtomicU64::new(0),
            not_modified_total: AtomicU64::new(0),
            cache_misses_total: AtomicU64::new(0),
            singleflight_coalesced_total: AtomicU64::new(0),
            subset_executions_total: AtomicU64::new(0),
            status_400_total: AtomicU64::new(0),
            status_403_total: AtomicU64::new(0),
            status_404_total: AtomicU64::new(0),
            status_429_total: AtomicU64::new(0),
            status_500_total: AtomicU64::new(0),
            subset_duration_us_sum: AtomicU64::new(0),
            subset_duration_count: AtomicU64::new(0),
            subset_duration_buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            http_duration_us_sum: AtomicU64::new(0),
            http_duration_count: AtomicU64::new(0),
            http_duration_buckets: std::array::from_fn(|_| AtomicU64::new(0)),
        }
    }

    #[inline]
    pub fn inc_request(&self) {
        self.requests_total.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn record_cache_outcome(&self, kind: CacheHitKind) {
        match kind {
            CacheHitKind::MemoryHit => {
                self.cache_hits_total.fetch_add(1, Ordering::Relaxed);
                self.mem_cache_hits_total.fetch_add(1, Ordering::Relaxed);
            }
            CacheHitKind::DiskHit => {
                self.cache_hits_total.fetch_add(1, Ordering::Relaxed);
                self.disk_cache_hits_total.fetch_add(1, Ordering::Relaxed);
            }
            CacheHitKind::CoalescedHit => {
                self.cache_hits_total.fetch_add(1, Ordering::Relaxed);
                self.singleflight_coalesced_total
                    .fetch_add(1, Ordering::Relaxed);
            }
            CacheHitKind::Miss => {
                self.cache_misses_total.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    #[inline]
    pub fn inc_not_modified(&self) {
        self.cache_hits_total.fetch_add(1, Ordering::Relaxed);
        self.not_modified_total.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn record_subset_execution(&self, elapsed_us: u64) {
        self.subset_executions_total.fetch_add(1, Ordering::Relaxed);
        self.subset_duration_us_sum
            .fetch_add(elapsed_us, Ordering::Relaxed);
        self.subset_duration_count.fetch_add(1, Ordering::Relaxed);
        let ms = elapsed_us as f64 / 1000.0;
        for (idx, &bound) in SUBSET_BUCKETS_MS.iter().enumerate() {
            if ms <= bound {
                self.subset_duration_buckets[idx].fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    #[inline]
    pub fn record_http_duration(&self, elapsed_us: u64) {
        self.http_duration_us_sum
            .fetch_add(elapsed_us, Ordering::Relaxed);
        self.http_duration_count.fetch_add(1, Ordering::Relaxed);
        let ms = elapsed_us as f64 / 1000.0;
        for (idx, &bound) in HTTP_BUCKETS_MS.iter().enumerate() {
            if ms <= bound {
                self.http_duration_buckets[idx].fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    #[inline]
    pub fn inc_400(&self) {
        self.status_400_total.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_403(&self) {
        self.status_403_total.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_404(&self) {
        self.status_404_total.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_429(&self) {
        self.status_429_total.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_500(&self) {
        self.status_500_total.fetch_add(1, Ordering::Relaxed);
    }

    pub fn subset_executions(&self) -> u64 {
        self.subset_executions_total.load(Ordering::Relaxed)
    }

    pub fn singleflight_coalesced(&self) -> u64 {
        self.singleflight_coalesced_total.load(Ordering::Relaxed)
    }

    pub fn not_modified_count(&self) -> u64 {
        self.not_modified_total.load(Ordering::Relaxed)
    }

    pub fn disk_cache_hits(&self) -> u64 {
        self.disk_cache_hits_total.load(Ordering::Relaxed)
    }

    pub fn render_prometheus(
        &self,
        catalog_fonts: usize,
        mem_entries: usize,
        mem_bytes: usize,
        disk_bytes: u64,
        disk_evictions: u64,
    ) -> String {
        let mut out = String::with_capacity(3072);
        write_counter(
            &mut out,
            "windfonts_subsetd_requests_total",
            "Total subset and CSS HTTP requests.",
            self.requests_total.load(Ordering::Relaxed),
        );
        write_counter(
            &mut out,
            "windfonts_subsetd_cache_hits_total",
            "Total cache hits (memory, disk, singleflight, or 304).",
            self.cache_hits_total.load(Ordering::Relaxed),
        );
        write_counter(
            &mut out,
            "windfonts_subsetd_mem_cache_hits_total",
            "Total L1 in-memory LRU cache hits.",
            self.mem_cache_hits_total.load(Ordering::Relaxed),
        );
        write_counter(
            &mut out,
            "windfonts_subsetd_disk_cache_hits_total",
            "Total L2 disk cache hits promoted to L1 memory.",
            self.disk_cache_hits_total.load(Ordering::Relaxed),
        );
        write_counter(
            &mut out,
            "windfonts_subsetd_disk_cache_evictions_total",
            "Total L2 disk cache files evicted under byte quota.",
            disk_evictions,
        );
        write_counter(
            &mut out,
            "windfonts_subsetd_not_modified_total",
            "Total 304 Not Modified conditional responses.",
            self.not_modified_total.load(Ordering::Relaxed),
        );
        write_counter(
            &mut out,
            "windfonts_subsetd_cache_misses_total",
            "Total cold cache misses triggering subsetting.",
            self.cache_misses_total.load(Ordering::Relaxed),
        );
        write_counter(
            &mut out,
            "windfonts_subsetd_singleflight_coalesced_total",
            "Concurrent requests coalesced via single-flight.",
            self.singleflight_coalesced_total.load(Ordering::Relaxed),
        );
        write_counter(
            &mut out,
            "windfonts_subsetd_subset_executions_total",
            "Total HarfBuzz + WOFF2 subset executions.",
            self.subset_executions_total.load(Ordering::Relaxed),
        );

        let _ = writeln!(
            out,
            "# HELP windfonts_subsetd_rejected_total Rejected requests by HTTP status code."
        );
        let _ = writeln!(out, "# TYPE windfonts_subsetd_rejected_total counter");
        for (code, atom) in [
            ("400", &self.status_400_total),
            ("403", &self.status_403_total),
            ("404", &self.status_404_total),
            ("429", &self.status_429_total),
            ("500", &self.status_500_total),
        ] {
            let _ = writeln!(
                out,
                "windfonts_subsetd_rejected_total{{status=\"{code}\"}} {}",
                atom.load(Ordering::Relaxed)
            );
        }

        write_histogram(
            &mut out,
            "windfonts_subsetd_subset_duration_ms",
            "HarfBuzz + WOFF2 subsetting latency in milliseconds.",
            &SUBSET_BUCKETS_MS,
            &self.subset_duration_buckets,
            self.subset_duration_us_sum.load(Ordering::Relaxed),
            self.subset_duration_count.load(Ordering::Relaxed),
        );
        write_histogram(
            &mut out,
            "windfonts_subsetd_http_request_duration_ms",
            "End-to-end subset and CSS HTTP handler latency in milliseconds.",
            &HTTP_BUCKETS_MS,
            &self.http_duration_buckets,
            self.http_duration_us_sum.load(Ordering::Relaxed),
            self.http_duration_count.load(Ordering::Relaxed),
        );

        write_gauge(
            &mut out,
            "windfonts_subsetd_catalog_fonts",
            "Number of allowlisted fonts in catalog.",
            catalog_fonts as u64,
        );
        write_gauge(
            &mut out,
            "windfonts_subsetd_cache_entries",
            "Current number of entries in memory LRU cache.",
            mem_entries as u64,
        );
        write_gauge(
            &mut out,
            "windfonts_subsetd_cache_bytes",
            "Current byte usage of memory LRU cache.",
            mem_bytes as u64,
        );
        write_gauge(
            &mut out,
            "windfonts_subsetd_disk_cache_bytes",
            "Current byte usage of optional disk cache.",
            disk_bytes,
        );
        out
    }
}

fn write_counter(out: &mut String, name: &str, help: &str, val: u64) {
    let _ = writeln!(out, "# HELP {name} {help}");
    let _ = writeln!(out, "# TYPE {name} counter");
    let _ = writeln!(out, "{name} {val}");
}

fn write_gauge(out: &mut String, name: &str, help: &str, val: u64) {
    let _ = writeln!(out, "# HELP {name} {help}");
    let _ = writeln!(out, "# TYPE {name} gauge");
    let _ = writeln!(out, "{name} {val}");
}

fn write_histogram(
    out: &mut String,
    name: &str,
    help: &str,
    bounds: &[f64],
    buckets: &[AtomicU64],
    sum_us: u64,
    count: u64,
) {
    let sum_ms = sum_us as f64 / 1000.0;
    let _ = writeln!(out, "# HELP {name} {help}");
    let _ = writeln!(out, "# TYPE {name} histogram");
    for (idx, &bound) in bounds.iter().enumerate() {
        let bucket_val = buckets[idx].load(Ordering::Relaxed);
        let _ = writeln!(out, "{name}_bucket{{le=\"{bound}\"}} {bucket_val}");
    }
    let _ = writeln!(out, "{name}_bucket{{le=\"+Inf\"}} {count}");
    let _ = writeln!(out, "{name}_sum {sum_ms:.3}");
    let _ = writeln!(out, "{name}_count {count}");
}
