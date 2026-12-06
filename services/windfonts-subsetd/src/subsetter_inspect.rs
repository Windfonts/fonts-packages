use std::collections::BTreeSet;

#[derive(Debug, Clone)]
pub struct Woff2Inspection {
    pub sfnt_size: usize,
    pub tables: BTreeSet<String>,
    pub name_ids: BTreeSet<u16>,
    pub layout_features: BTreeSet<String>,
    pub gsub_features: BTreeSet<String>,
    pub gpos_features: BTreeSet<String>,
    pub cmap_formats: BTreeSet<u16>,
    pub uvs_selectors: BTreeSet<u32>,
}

pub fn inspect_woff2(woff2_bytes: &[u8]) -> Result<Woff2Inspection, String> {
    if woff2_bytes.len() < 4 || &woff2_bytes[..4] != b"wOF2" {
        return Err("missing wOF2 header".to_string());
    }
    let sfnt = woff::version2::decompress(woff2_bytes)
        .ok_or_else(|| "woff2 decompress failed".to_string())?;
    if sfnt.len() < 12 {
        return Err("decompressed SFNT too short".to_string());
    }
    let num_tables = u16::from_be_bytes([sfnt[4], sfnt[5]]) as usize;
    let mut tables = BTreeSet::new();
    let mut name_ids = BTreeSet::new();
    let mut layout_features = BTreeSet::new();
    let mut gsub_features = BTreeSet::new();
    let mut gpos_features = BTreeSet::new();
    let mut cmap_formats = BTreeSet::new();
    let mut uvs_selectors = BTreeSet::new();

    for i in 0..num_tables {
        let rec = 12 + i * 16;
        if rec + 16 > sfnt.len() {
            break;
        }
        let tag = String::from_utf8_lossy(&sfnt[rec..rec + 4]).to_string();
        let offset = u32::from_be_bytes(sfnt[rec + 8..rec + 12].try_into().unwrap()) as usize;
        let length = u32::from_be_bytes(sfnt[rec + 12..rec + 16].try_into().unwrap()) as usize;
        if offset + length > sfnt.len() {
            continue;
        }
        let slice = &sfnt[offset..offset + length];
        if tag == "name" && slice.len() >= 6 {
            let count = u16::from_be_bytes([slice[2], slice[3]]) as usize;
            for n in 0..count {
                let nr = 6 + n * 12;
                if nr + 12 <= slice.len() {
                    name_ids.insert(u16::from_be_bytes([slice[nr + 6], slice[nr + 7]]));
                }
            }
        } else if (tag == "GSUB" || tag == "GPOS") && slice.len() >= 10 {
            let feat_off = u16::from_be_bytes([slice[6], slice[7]]) as usize;
            if feat_off + 2 <= slice.len() {
                let fcount = u16::from_be_bytes([slice[feat_off], slice[feat_off + 1]]) as usize;
                for f in 0..fcount {
                    let fr = feat_off + 2 + f * 6;
                    if fr + 6 <= slice.len() {
                        let ft = String::from_utf8_lossy(&slice[fr..fr + 4]).to_string();
                        if tag == "GSUB" {
                            gsub_features.insert(ft.clone());
                        } else {
                            gpos_features.insert(ft.clone());
                        }
                        layout_features.insert(ft);
                    }
                }
            }
        } else if tag == "cmap" && slice.len() >= 4 {
            parse_cmap_subtables(slice, &mut cmap_formats, &mut uvs_selectors);
        }
        tables.insert(tag);
    }

    Ok(Woff2Inspection {
        sfnt_size: sfnt.len(),
        tables,
        name_ids,
        layout_features,
        gsub_features,
        gpos_features,
        cmap_formats,
        uvs_selectors,
    })
}

fn parse_cmap_subtables(
    slice: &[u8],
    cmap_formats: &mut BTreeSet<u16>,
    uvs_selectors: &mut BTreeSet<u32>,
) {
    let sub_count = u16::from_be_bytes([slice[2], slice[3]]) as usize;
    for s in 0..sub_count {
        let er = 4 + s * 8;
        if er + 8 > slice.len() {
            break;
        }
        let sub_off = u32::from_be_bytes(slice[er + 4..er + 8].try_into().unwrap()) as usize;
        if sub_off + 2 > slice.len() {
            continue;
        }
        let fmt = u16::from_be_bytes([slice[sub_off], slice[sub_off + 1]]);
        cmap_formats.insert(fmt);
        if fmt == 14 && sub_off + 10 <= slice.len() {
            let n_recs =
                u32::from_be_bytes(slice[sub_off + 6..sub_off + 10].try_into().unwrap()) as usize;
            for r in 0..n_recs {
                let vr = sub_off + 10 + r * 11;
                if vr + 11 <= slice.len() {
                    let vs = ((slice[vr] as u32) << 16)
                        | ((slice[vr + 1] as u32) << 8)
                        | (slice[vr + 2] as u32);
                    uvs_selectors.insert(vs);
                }
            }
        }
    }
}
