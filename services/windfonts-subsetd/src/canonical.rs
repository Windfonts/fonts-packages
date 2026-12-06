use sha2::{Digest, Sha256};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalSubset {
    pub codepoints: Vec<u32>,
    pub canonical_text: String,
    pub sorted_hex: String,
    pub compact_hex: String,
    pub legacy_sorted_hex: String,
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

#[inline]
pub fn is_filtered_zero_width(cp: u32) -> bool {
    matches!(
        cp,
        0x00AD
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x2064
            | 0x2066..=0x206F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
    )
}

#[inline]
pub fn is_variation_selector(cp: u32) -> bool {
    (0xFE00..=0xFE0F).contains(&cp) || (0xE0100..=0xE01EF).contains(&cp)
}

#[inline]
pub fn normalize_codepoint(cp: u32) -> Option<u32> {
    if cp == 0x00A0 {
        return Some(0x0020);
    }
    if is_filtered_control(cp) || is_filtered_zero_width(cp) {
        return None;
    }
    Some(cp)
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

    let mut legacy_cps: Vec<u32> = Vec::with_capacity(text.len().min(512));
    let mut codepoints: Vec<u32> = Vec::with_capacity(text.len().min(512));

    for ch in text.chars() {
        let raw_cp = ch as u32;
        if !is_filtered_control(raw_cp) {
            legacy_cps.push(raw_cp);
        }
        if let Some(norm_cp) = normalize_codepoint(raw_cp) {
            codepoints.push(norm_cp);
        }
    }

    codepoints.sort_unstable();
    codepoints.dedup();

    let has_base_char = codepoints.iter().any(|&cp| !is_variation_selector(cp));
    if !has_base_char {
        return Err(CanonicalError::EmptyInput);
    }

    let count = codepoints.len();
    if count > max_unique_chars {
        return Err(CanonicalError::TooManyChars {
            count,
            limit: max_unique_chars,
        });
    }

    legacy_cps.sort_unstable();
    legacy_cps.dedup();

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
    let legacy_sorted_hex = legacy_cps
        .iter()
        .map(|cp| format!("{cp:04x}"))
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
        legacy_sorted_hex,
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
    fn permutation_zero_width_nbsp_and_ivs_boundaries() {
        let a = canonicalize_text("Syhtcjk", "文风 字体2026！", false, 300).unwrap();
        let b = canonicalize_text(
            "Syhtcjk",
            "\u{FEFF}\0\n！6202体字\u{00A0}风\u{200B}\u{00AD}\u{2060}文\x7f\u{0085}",
            false,
            300,
        )
        .unwrap();
        assert_eq!(a.codepoints, b.codepoints);
        assert_eq!(a.cache_key, b.cache_key);
        assert_eq!(a.etag, b.etag);
        assert_ne!(b.legacy_sorted_hex, b.sorted_hex);

        let ivs = canonicalize_text("Syhtcjk", "葛\u{E0100}侮\u{FE00}", false, 300).unwrap();
        assert!(ivs.codepoints.contains(&0xE0100));
        assert!(ivs.codepoints.contains(&0xFE00));
        assert!(ivs.unicode_range.contains("U+E0100"));

        assert_eq!(
            canonicalize_text("Syhtcjk", "\u{200B}\u{FEFF}\u{00AD}", false, 300),
            Err(CanonicalError::EmptyInput)
        );
        assert_eq!(
            canonicalize_text("Syhtcjk", "\u{FE00}\u{E0100}", false, 300),
            Err(CanonicalError::EmptyInput)
        );

        let q = parse_query_map("text=%E6%96%87%ED%A0%80%E9%A3%8E").unwrap();
        assert_eq!(q.get("text").map(String::as_str), Some("文风"));

        let over: String = (0x4E00..0x4E00 + 301).filter_map(char::from_u32).collect();
        assert!(matches!(
            canonicalize_text("syhtcn", &over, false, 300),
            Err(CanonicalError::TooManyChars {
                count: 301,
                limit: 300
            })
        ));
    }
}
