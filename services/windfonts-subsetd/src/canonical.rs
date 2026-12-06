use sha2::{Digest, Sha256};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalSubset {
    pub codepoints: Vec<u32>,
    pub canonical_text: String,
    pub sorted_hex: String,
    pub compact_hex: String,
    pub unicode_range: String,
    pub cache_key: String,
    pub etag: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanonicalError {
    EmptyInput,
    TooManyChars { count: usize, limit: usize },
}

impl CanonicalError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::EmptyInput => "empty_text",
            Self::TooManyChars { .. } => "too_many_chars",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::EmptyInput => {
                "text contains zero valid printable Unicode scalar values; use static font slices"
                    .to_string()
            }
            Self::TooManyChars { count, limit } => format!(
                "unique character count {count} exceeds limit {limit}; fallback to v2 static slices"
            ),
        }
    }
}

#[inline]
pub fn is_filtered_control(cp: u32) -> bool {
    cp <= 0x001F || (0x007F..=0x009F).contains(&cp)
}

pub fn canonicalize_text(
    font_id: &str,
    text: &str,
    vertical: bool,
    max_unique_chars: usize,
) -> Result<CanonicalSubset, CanonicalError> {
    if text.is_empty() {
        return Err(CanonicalError::EmptyInput);
    }

    let mut codepoints: Vec<u32> = text
        .chars()
        .map(|ch| ch as u32)
        .filter(|&cp| !is_filtered_control(cp))
        .collect();

    if codepoints.is_empty() {
        return Err(CanonicalError::EmptyInput);
    }

    codepoints.sort_unstable();
    codepoints.dedup();

    let count = codepoints.len();
    if count > max_unique_chars {
        return Err(CanonicalError::TooManyChars {
            count,
            limit: max_unique_chars,
        });
    }

    let canonical_text: String = codepoints
        .iter()
        .filter_map(|&cp| char::from_u32(cp))
        .collect();
    let sorted_hex = codepoints
        .iter()
        .map(|cp| format!("{cp:04x}"))
        .collect::<Vec<_>>()
        .join(",");
    let compact_hex = codepoints
        .iter()
        .map(|cp| format!("{cp:x}"))
        .collect::<Vec<_>>()
        .join(",");

    let unicode_range = build_unicode_range(&codepoints);
    let flags = if vertical { "v1" } else { "v0" };
    let digest = Sha256::digest(format!("{font_id}:{flags}:{sorted_hex}").as_bytes());
    let cache_key = hex::encode(digest);
    let etag = format!("\"{}\"", &cache_key[..16]);

    Ok(CanonicalSubset {
        codepoints,
        canonical_text,
        sorted_hex,
        compact_hex,
        unicode_range,
        cache_key,
        etag,
    })
}

pub fn build_unicode_range(sorted_codepoints: &[u32]) -> String {
    if sorted_codepoints.is_empty() {
        return String::new();
    }
    let mut ranges: Vec<String> = Vec::new();
    let mut start = sorted_codepoints[0];
    let mut prev = start;
    for &cp in &sorted_codepoints[1..] {
        if cp == prev + 1 {
            prev = cp;
        } else {
            ranges.push(format_range(start, prev));
            start = cp;
            prev = cp;
        }
    }
    ranges.push(format_range(start, prev));
    ranges.join(",")
}

#[inline]
fn format_range(start: u32, end: u32) -> String {
    if start == end {
        format!("U+{start:04X}")
    } else {
        format!("U+{start:04X}-{end:04X}")
    }
}

pub fn parse_query_map(raw: &str) -> Result<HashMap<String, String>, &'static str> {
    let mut map = HashMap::new();
    for pair in raw.split('&').filter(|s| !s.is_empty()) {
        let (k_raw, v_raw) = pair.split_once('=').unwrap_or((pair, ""));
        map.insert(decode_query_component(k_raw)?, decode_query_component(v_raw)?);
    }
    Ok(map)
}

pub fn decode_query_component(input: &str) -> Result<String, &'static str> {
    let bytes = input.as_bytes();
    let mut raw = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                raw.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return Err("truncated percent escape in query");
                }
                let hi = (bytes[i + 1] as char)
                    .to_digit(16)
                    .ok_or("invalid hex in percent escape")?;
                let lo = (bytes[i + 2] as char)
                    .to_digit(16)
                    .ok_or("invalid hex in percent escape")?;
                raw.push(((hi << 4) | lo) as u8);
                i += 3;
            }
            b => {
                raw.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(strip_cesu8_surrogates(&raw)).map_err(|_| "query parameter is not valid UTF-8")
}

fn strip_cesu8_surrogates(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if i + 2 < bytes.len()
            && bytes[i] == 0xED
            && (0xA0..=0xBF).contains(&bytes[i + 1])
            && (0x80..=0xBF).contains(&bytes[i + 2])
        {
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    out
}

pub fn sanitize_css_family(family: &str) -> Option<String> {
    let trimmed = family.trim();
    if trimmed.is_empty() || trimmed.len() > 80 {
        return None;
    }
    trimmed
        .chars()
        .all(|ch| ch.is_alphanumeric() || matches!(ch, '-' | '_' | ' '))
        .then(|| trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permutation_controls_surrogates_and_limits() {
        let a = canonicalize_text("Syhtcjk", "文风字体2026！", false, 300).unwrap();
        let b = canonicalize_text("Syhtcjk", "\0\n！6202体字风文\x7f\u{0085}文风2026", false, 300).unwrap();
        assert_eq!(a.codepoints, b.codepoints);
        assert_eq!(a.cache_key, b.cache_key);
        assert_eq!(a.etag, b.etag);

        let q = parse_query_map("text=%E6%96%87%ED%A0%80%E9%A3%8E").unwrap();
        assert_eq!(q.get("text").map(String::as_str), Some("文风"));

        let over: String = (0x4E00..0x4E00 + 301).filter_map(char::from_u32).collect();
        assert!(matches!(
            canonicalize_text("syhtcn", &over, false, 300),
            Err(CanonicalError::TooManyChars { count: 301, limit: 300 })
        ));
        assert_eq!(
            canonicalize_text("Ddjbt", "ABC123中", false, 300).unwrap().unicode_range,
            "U+0031-0033,U+0041-0043,U+4E2D"
        );
    }
}
