use crate::canonical::CanonicalSubset;
use axum::http::HeaderMap;
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use sha2::Sha256;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::str::FromStr;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthError {
    MissingSignature,
    InvalidSignature,
    ExpiredSignature,
}

impl AuthError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::MissingSignature => "missing_signature",
            Self::InvalidSignature => "invalid_signature",
            Self::ExpiredSignature => "expired_signature",
        }
    }

    pub fn message(&self) -> &'static str {
        match self {
            Self::MissingSignature => "HMAC signature parameter 'sig' is required",
            Self::InvalidSignature => "HMAC signature verification failed",
            Self::ExpiredSignature => "HMAC signature timestamp 'exp' has expired",
        }
    }
}

pub fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn canonical_hmac_payload(font_id: &str, sorted_hex: &str, exp: Option<u64>) -> String {
    match exp {
        Some(ts) => format!("{font_id}|{sorted_hex}|{ts}"),
        None => format!("{font_id}|{sorted_hex}|"),
    }
}

pub fn compute_hmac_hex(secret: &[u8], font_id: &str, sorted_hex: &str, exp: Option<u64>) -> String {
    let payload = canonical_hmac_payload(font_id, sorted_hex, exp);
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts arbitrary key length");
    mac.update(payload.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

pub fn verify_hmac_request(
    secret: Option<&[u8]>,
    font_id: &str,
    canonical: &CanonicalSubset,
    sig: Option<&str>,
    exp: Option<u64>,
    now_unix: u64,
) -> Result<(), AuthError> {
    let Some(secret_bytes) = secret else {
        return Ok(());
    };

    if let Some(exp_ts) = exp {
        if now_unix > exp_ts {
            return Err(AuthError::ExpiredSignature);
        }
    }

    let raw_sig = sig
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or(AuthError::MissingSignature)?;
    let sig_bytes = hex::decode(raw_sig).map_err(|_| AuthError::InvalidSignature)?;
    if sig_bytes.len() != 32 {
        return Err(AuthError::InvalidSignature);
    }

    let primary_payload = canonical_hmac_payload(font_id, &canonical.sorted_hex, exp);
    if verify_tag(secret_bytes, primary_payload.as_bytes(), &sig_bytes) {
        return Ok(());
    }

    if canonical.compact_hex != canonical.sorted_hex {
        let compat_payload = canonical_hmac_payload(font_id, &canonical.compact_hex, exp);
        if verify_tag(secret_bytes, compat_payload.as_bytes(), &sig_bytes) {
            return Ok(());
        }
    }

    if canonical.legacy_sorted_hex != canonical.sorted_hex {
        let legacy_payload = canonical_hmac_payload(font_id, &canonical.legacy_sorted_hex, exp);
        if verify_tag(secret_bytes, legacy_payload.as_bytes(), &sig_bytes) {
            return Ok(());
        }
    }

    Err(AuthError::InvalidSignature)
}

fn verify_tag(secret: &[u8], message: &[u8], tag: &[u8]) -> bool {
    let Ok(mut mac) = HmacSha256::new_from_slice(secret) else {
        return false;
    };
    mac.update(message);
    mac.verify_slice(tag).is_ok()
}

#[derive(Debug, Clone)]
struct Bucket {
    tokens: f64,
    last_refill: Instant,
}

struct RateStore {
    buckets: HashMap<IpAddr, Bucket>,
}

pub struct IpRateLimiter {
    rps: f64,
    burst: f64,
    max_tracked_ips: usize,
    store: Mutex<RateStore>,
}

impl IpRateLimiter {
    pub fn new(rps: f64, burst: f64) -> Self {
        Self {
            rps,
            burst,
            max_tracked_ips: 65_536,
            store: Mutex::new(RateStore {
                buckets: HashMap::new(),
            }),
        }
    }

    pub fn check(&self, ip: IpAddr) -> Result<(), u64> {
        let now = Instant::now();
        let mut guard = self.store.lock();

        if guard.buckets.len() >= self.max_tracked_ips && !guard.buckets.contains_key(&ip) {
            let stale_cutoff = self.burst / self.rps.max(0.1);
            guard
                .buckets
                .retain(|_, b| now.duration_since(b.last_refill).as_secs_f64() < stale_cutoff);
            if guard.buckets.len() >= self.max_tracked_ips {
                if let Some(&first_ip) = guard.buckets.keys().next() {
                    guard.buckets.remove(&first_ip);
                }
            }
        }

        let bucket = guard.buckets.entry(ip).or_insert(Bucket {
            tokens: self.burst,
            last_refill: now,
        });

        let elapsed = now.duration_since(bucket.last_refill).as_secs_f64();
        if elapsed > 0.0 {
            bucket.tokens = (bucket.tokens + elapsed * self.rps).min(self.burst);
            bucket.last_refill = now;
        }

        if bucket.tokens >= 1.0 {
            bucket.tokens -= 1.0;
            Ok(())
        } else {
            let deficit = 1.0 - bucket.tokens;
            let retry_secs = (deficit / self.rps).ceil().max(1.0) as u64;
            Err(retry_secs)
        }
    }
}

pub fn extract_client_ip(headers: &HeaderMap, peer: Option<SocketAddr>) -> IpAddr {
    if let Some(val) = headers.get("x-real-ip").and_then(|v| v.to_str().ok()) {
        if let Ok(ip) = IpAddr::from_str(val.trim()) {
            return ip;
        }
    }
    if let Some(val) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        if let Some(first) = val.split(',').next() {
            if let Ok(ip) = IpAddr::from_str(first.trim()) {
                return ip;
            }
        }
    }
    peer.map(|p| p.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canonical::canonicalize_text;

    #[test]
    fn hmac_valid_legacy_nbsp_expired_and_tampered() {
        let secret = b"test-edge-hmac-key";
        let sub = canonicalize_text("syhtcn", "文风\u{00A0}\u{200B}2026", false, 300).unwrap();
        let norm_sig = compute_hmac_hex(secret, "syhtcn", &sub.sorted_hex, Some(2_000_000_000));
        let legacy_sig =
            compute_hmac_hex(secret, "syhtcn", &sub.legacy_sorted_hex, Some(2_000_000_000));

        assert!(verify_hmac_request(
            Some(secret),
            "syhtcn",
            &sub,
            Some(&norm_sig),
            Some(2_000_000_000),
            1_900_000_000
        )
        .is_ok());

        assert!(verify_hmac_request(
            Some(secret),
            "syhtcn",
            &sub,
            Some(&legacy_sig),
            Some(2_000_000_000),
            1_900_000_000
        )
        .is_ok());

        assert_eq!(
            verify_hmac_request(
                Some(secret),
                "syhtcn",
                &sub,
                Some(&norm_sig),
                Some(2_000_000_000),
                2_000_000_001
            ),
            Err(AuthError::ExpiredSignature)
        );

        let tampered = canonicalize_text("syhtcn", "文风 2027", false, 300).unwrap();
        assert_eq!(
            verify_hmac_request(
                Some(secret),
                "syhtcn",
                &tampered,
                Some(&norm_sig),
                Some(2_000_000_000),
                1_900_000_000
            ),
            Err(AuthError::InvalidSignature)
        );
    }

    #[test]
    fn token_bucket_enforces_burst_and_returns_retry_after() {
        let limiter = IpRateLimiter::new(5.0, 3.0);
        let ip = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 9));
        assert!(limiter.check(ip).is_ok());
        assert!(limiter.check(ip).is_ok());
        assert!(limiter.check(ip).is_ok());
        let retry = limiter.check(ip).unwrap_err();
        assert!(retry >= 1);
    }
}
