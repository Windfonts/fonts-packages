use std::fmt::Write;
use std::sync::atomic::{AtomicU64, Ordering};

const DURATION_BUCKETS_MS: [f64; 9] = [1.0, 2.5, 5.0, 10.0, 15.0, 25.0, 50.0, 100.0, 250.0];

pub struct Metrics {
    requests_total: AtomicU64,
    cache_hits_total: AtomicU64,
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
    subset_duration_buckets: [AtomicU64; 9],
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
        }
    }

    #[inline]
    pub fn inc_request(&self) {
        self.requests_total.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_cache_hit(&self, coalesced: bool) {
        self.cache_hits_total.fetch_add(1, Ordering::Relaxed);
        if coalesced {
            self.singleflight_coalesced_total
                .fetch_add(1, Ordering::Relaxed);
        }
    }

    #[inline]
    pub fn inc_cache_miss(&self) {
        self.cache_misses_total.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn record_subset_execution(&self, elapsed_us: u64) {
        self.subset_executions_total.fetch_add(1, Ordering::Relaxed);
        self.subset_duration_us_sum
            .fetch_add(elapsed_us, Ordering::Relaxed);
        self.subset_duration_count.fetch_add(1, Ordering::Relaxed);
        let ms = elapsed_us as f64 / 1000.0;
        for (idx, &bound) in DURATION_BUCKETS_MS.iter().enumerate() {
            if ms <= bound {
                self.subset_duration_buckets[idx].fetch_add(1, Ordering::Relaxed);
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

    pub fn render_prometheus(
        &self,
        catalog_fonts: usize,
        mem_entries: usize,
        mem_bytes: usize,
        disk_bytes: u64,
    ) -> String {
        let mut out = String::with_capacity(2048);
        let _ = writeln!(out, "# HELP windfonts_subsetd_requests_total Total subset and CSS HTTP requests.");
        let _ = writeln!(out, "# TYPE windfonts_subsetd_requests_total counter");
        let _ = writeln!(out, "windfonts_subsetd_requests_total {}", self.requests_total.load(Ordering::Relaxed));

        let _ = writeln!(out, "# HELP windfonts_subsetd_cache_hits_total Total cache hits (memory, disk, or singleflight).");
        let _ = writeln!(out, "# TYPE windfonts_subsetd_cache_hits_total counter");
        let _ = writeln!(out, "windfonts_subsetd_cache_hits_total {}", self.cache_hits_total.load(Ordering::Relaxed));

        let _ = writeln!(out, "# HELP windfonts_subsetd_cache_misses_total Total cold cache misses triggering subsetting.");
        let _ = writeln!(out, "# TYPE windfonts_subsetd_cache_misses_total counter");
        let _ = writeln!(out, "windfonts_subsetd_cache_misses_total {}", self.cache_misses_total.load(Ordering::Relaxed));

        let _ = writeln!(out, "# HELP windfonts_subsetd_singleflight_coalesced_total Concurrent requests coalesced via single-flight.");
        let _ = writeln!(out, "# TYPE windfonts_subsetd_singleflight_coalesced_total counter");
        let _ = writeln!(out, "windfonts_subsetd_singleflight_coalesced_total {}", self.singleflight_coalesced_total.load(Ordering::Relaxed));

        let _ = writeln!(out, "# HELP windfonts_subsetd_subset_executions_total Total HarfBuzz + WOFF2 subset executions.");
        let _ = writeln!(out, "# TYPE windfonts_subsetd_subset_executions_total counter");
        let _ = writeln!(out, "windfonts_subsetd_subset_executions_total {}", self.subset_executions_total.load(Ordering::Relaxed));

        let _ = writeln!(out, "# HELP windfonts_subsetd_rejected_total Rejected requests by HTTP status code.");
        let _ = writeln!(out, "# TYPE windfonts_subsetd_rejected_total counter");
        let _ = writeln!(out, "windfonts_subsetd_rejected_total{{status=\"400\"}} {}", self.status_400_total.load(Ordering::Relaxed));
        let _ = writeln!(out, "windfonts_subsetd_rejected_total{{status=\"403\"}} {}", self.status_403_total.load(Ordering::Relaxed));
        let _ = writeln!(out, "windfonts_subsetd_rejected_total{{status=\"404\"}} {}", self.status_404_total.load(Ordering::Relaxed));
        let _ = writeln!(out, "windfonts_subsetd_rejected_total{{status=\"429\"}} {}", self.status_429_total.load(Ordering::Relaxed));
        let _ = writeln!(out, "windfonts_subsetd_rejected_total{{status=\"500\"}} {}", self.status_500_total.load(Ordering::Relaxed));

        let count = self.subset_duration_count.load(Ordering::Relaxed);
        let sum_ms = self.subset_duration_us_sum.load(Ordering::Relaxed) as f64 / 1000.0;
        let _ = writeln!(out, "# HELP windfonts_subsetd_subset_duration_ms HarfBuzz + WOFF2 subsetting latency in milliseconds.");
        let _ = writeln!(out, "# TYPE windfonts_subsetd_subset_duration_ms histogram");
        for (idx, &bound) in DURATION_BUCKETS_MS.iter().enumerate() {
            let bucket_val = self.subset_duration_buckets[idx].load(Ordering::Relaxed);
            let _ = writeln!(out, "windfonts_subsetd_subset_duration_ms_bucket{{le=\"{bound}\"}} {bucket_val}");
        }
        let _ = writeln!(out, "windfonts_subsetd_subset_duration_ms_bucket{{le=\"+Inf\"}} {count}");
        let _ = writeln!(out, "windfonts_subsetd_subset_duration_ms_sum {sum_ms:.3}");
        let _ = writeln!(out, "windfonts_subsetd_subset_duration_ms_count {count}");

        let _ = writeln!(out, "# HELP windfonts_subsetd_catalog_fonts Number of allowlisted fonts in catalog.");
        let _ = writeln!(out, "# TYPE windfonts_subsetd_catalog_fonts gauge");
        let _ = writeln!(out, "windfonts_subsetd_catalog_fonts {catalog_fonts}");

        let _ = writeln!(out, "# HELP windfonts_subsetd_cache_entries Current number of entries in memory LRU cache.");
        let _ = writeln!(out, "# TYPE windfonts_subsetd_cache_entries gauge");
        let _ = writeln!(out, "windfonts_subsetd_cache_entries {mem_entries}");

        let _ = writeln!(out, "# HELP windfonts_subsetd_cache_bytes Current byte usage of memory LRU cache.");
        let _ = writeln!(out, "# TYPE windfonts_subsetd_cache_bytes gauge");
        let _ = writeln!(out, "windfonts_subsetd_cache_bytes {mem_bytes}");

        let _ = writeln!(out, "# HELP windfonts_subsetd_disk_cache_bytes Current byte usage of optional disk cache.");
        let _ = writeln!(out, "# TYPE windfonts_subsetd_disk_cache_bytes gauge");
        let _ = writeln!(out, "windfonts_subsetd_disk_cache_bytes {disk_bytes}");
        out
    }
}
