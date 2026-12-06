use crate::config::FontSpec;
use bytes::Bytes;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::ffi::{c_char, c_uint, CString};
use std::path::Path;
use std::sync::{Arc, OnceLock};
use tokio::sync::Semaphore;

#[path = "subsetter_inspect.rs"]
mod inspect;
pub use inspect::{inspect_woff2, Woff2Inspection};

#[repr(C)]
struct HbBlob(u8);
#[repr(C)]
struct HbFace(u8);
#[repr(C)]
struct HbSet(u8);
#[repr(C)]
struct HbSubsetInput(u8);

const HB_SUBSET_SETS_DROP_TABLE_TAG: c_uint = 3;
const HB_SUBSET_SETS_NAME_ID: c_uint = 4;
const HB_SUBSET_SETS_LAYOUT_FEATURE_TAG: c_uint = 6;

pub const OFL_NAME_IDS: [u32; 8] = [0, 1, 2, 4, 5, 6, 13, 14];

pub const HORIZONTAL_LAYOUT_FEATURES: [&[u8; 4]; 18] = [
    b"kern", b"liga", b"clig", b"calt", b"ccmp", b"locl", b"mark", b"mkmk", b"palt", b"halt",
    b"chws", b"tnum", b"pnum", b"lnum", b"onum", b"zero", b"case", b"cpsp",
];

pub const VERTICAL_LAYOUT_FEATURES: [&[u8; 4]; 8] = [
    b"vert", b"vrt2", b"vpal", b"vhal", b"vkna", b"vchw", b"vkrn", b"valt",
];

const fn hb_tag(tag: &[u8; 4]) -> u32 {
    ((tag[0] as u32) << 24) | ((tag[1] as u32) << 16) | ((tag[2] as u32) << 8) | (tag[3] as u32)
}

extern "C" {
    fn hb_blob_create_from_file_or_fail(file_name: *const c_char) -> *mut HbBlob;
    fn hb_blob_make_immutable(blob: *mut HbBlob);
    fn hb_blob_get_data(blob: *mut HbBlob, length: *mut c_uint) -> *const c_char;
    fn hb_blob_destroy(blob: *mut HbBlob);

    fn hb_face_create(blob: *mut HbBlob, index: c_uint) -> *mut HbFace;
    fn hb_face_make_immutable(face: *mut HbFace);
    fn hb_face_reference_blob(face: *mut HbFace) -> *mut HbBlob;
    fn hb_face_destroy(face: *mut HbFace);

    fn hb_set_clear(set: *mut HbSet);
    fn hb_set_add(set: *mut HbSet, codepoint: u32);
    fn hb_set_del(set: *mut HbSet, codepoint: u32);
    fn hb_set_add_sorted_array(
        set: *mut HbSet,
        sorted_codepoints: *const u32,
        num_codepoints: c_uint,
    );

    fn hb_subset_preprocess(source: *mut HbFace) -> *mut HbFace;
    fn hb_subset_input_create_or_fail() -> *mut HbSubsetInput;
    fn hb_subset_input_destroy(input: *mut HbSubsetInput);
    fn hb_subset_input_unicode_set(input: *mut HbSubsetInput) -> *mut HbSet;
    fn hb_subset_input_set(input: *mut HbSubsetInput, set_type: c_uint) -> *mut HbSet;
    fn hb_subset_or_fail(source: *mut HbFace, input: *const HbSubsetInput) -> *mut HbFace;
}

struct PreprocessedFace {
    face: *mut HbFace,
}

unsafe impl Send for PreprocessedFace {}
unsafe impl Sync for PreprocessedFace {}

impl Drop for PreprocessedFace {
    fn drop(&mut self) {
        if !self.face.is_null() {
            unsafe { hb_face_destroy(self.face) };
        }
    }
}

impl PreprocessedFace {
    fn load(path: &Path) -> Result<Self, String> {
        let path_str = path
            .to_str()
            .ok_or_else(|| format!("non-UTF8 font path '{}'", path.display()))?;
        let c_path = CString::new(path_str).map_err(|_| "font path contains NUL byte".to_string())?;

        unsafe {
            let blob = hb_blob_create_from_file_or_fail(c_path.as_ptr());
            if blob.is_null() {
                return Err(format!("hb_blob_create_from_file_or_fail failed for '{path_str}'"));
            }
            hb_blob_make_immutable(blob);

            let raw_face = hb_face_create(blob, 0);
            hb_blob_destroy(blob);
            if raw_face.is_null() {
                return Err(format!("hb_face_create failed for '{path_str}'"));
            }
            hb_face_make_immutable(raw_face);

            let prep = hb_subset_preprocess(raw_face);
            hb_face_destroy(raw_face);
            if prep.is_null() {
                return Err(format!("hb_subset_preprocess failed for '{path_str}'"));
            }
            hb_face_make_immutable(prep);
            Ok(Self { face: prep })
        }
    }

    fn subset_to_woff2(
        &self,
        sorted_codepoints: &[u32],
        vertical: bool,
        woff2_quality: usize,
    ) -> Result<Bytes, String> {
        let sfnt_bytes = unsafe {
            let input = hb_subset_input_create_or_fail();
            if input.is_null() {
                return Err("hb_subset_input_create_or_fail returned null".to_string());
            }

            let unicode_set = hb_subset_input_unicode_set(input);
            hb_set_add_sorted_array(
                unicode_set,
                sorted_codepoints.as_ptr(),
                sorted_codepoints.len() as c_uint,
            );

            let name_set = hb_subset_input_set(input, HB_SUBSET_SETS_NAME_ID);
            hb_set_clear(name_set);
            for &nid in &OFL_NAME_IDS {
                hb_set_add(name_set, nid);
            }

            let feat_set = hb_subset_input_set(input, HB_SUBSET_SETS_LAYOUT_FEATURE_TAG);
            for tag in HORIZONTAL_LAYOUT_FEATURES {
                hb_set_add(feat_set, hb_tag(tag));
            }

            let drop_set = hb_subset_input_set(input, HB_SUBSET_SETS_DROP_TABLE_TAG);
            hb_set_add(drop_set, hb_tag(b"DSIG"));

            if vertical {
                for tag in VERTICAL_LAYOUT_FEATURES {
                    hb_set_add(feat_set, hb_tag(tag));
                }
            } else {
                for tag in VERTICAL_LAYOUT_FEATURES {
                    hb_set_del(feat_set, hb_tag(tag));
                }
                for tag in [b"vhea", b"vmtx", b"VORG"] {
                    hb_set_add(drop_set, hb_tag(tag));
                }
            }

            let sub_face = hb_subset_or_fail(self.face, input);
            hb_subset_input_destroy(input);
            if sub_face.is_null() {
                return Err("hb_subset_or_fail failed".to_string());
            }

            let sub_blob = hb_face_reference_blob(sub_face);
            hb_face_destroy(sub_face);
            if sub_blob.is_null() {
                return Err("hb_face_reference_blob returned null".to_string());
            }

            let mut len: c_uint = 0;
            let data_ptr = hb_blob_get_data(sub_blob, &mut len);
            let slice = if data_ptr.is_null() || len == 0 {
                hb_blob_destroy(sub_blob);
                return Err("subset produced empty SFNT blob".to_string());
            } else {
                std::slice::from_raw_parts(data_ptr as *const u8, len as usize).to_vec()
            };
            hb_blob_destroy(sub_blob);
            slice
        };

        let woff2 = woff::version2::compress(&sfnt_bytes, "", woff2_quality, true)
            .ok_or_else(|| "woff2 compression failed".to_string())?;
        if woff2.len() < 4 || &woff2[..4] != b"wOF2" {
            return Err("compressed output missing wOF2 magic header".to_string());
        }
        Ok(Bytes::from(woff2))
    }
}

struct ManagedFont {
    spec: FontSpec,
    face: OnceLock<Result<Arc<PreprocessedFace>, String>>,
    init_lock: Mutex<()>,
}

pub struct FontEngine {
    fonts: HashMap<String, Arc<ManagedFont>>,
    semaphore: Arc<Semaphore>,
    woff2_quality: usize,
}

impl FontEngine {
    pub fn new(
        catalog: HashMap<String, FontSpec>,
        worker_concurrency: usize,
        woff2_quality: usize,
    ) -> Result<Self, String> {
        let mut fonts = HashMap::with_capacity(catalog.len());
        for (id, spec) in catalog {
            let managed = Arc::new(ManagedFont {
                spec: spec.clone(),
                face: OnceLock::new(),
                init_lock: Mutex::new(()),
            });
            if spec.preload {
                let loaded = PreprocessedFace::load(&spec.source_path)?;
                let _ = managed.face.set(Ok(Arc::new(loaded)));
            }
            fonts.insert(id, managed);
        }
        Ok(Self {
            fonts,
            semaphore: Arc::new(Semaphore::new(worker_concurrency.max(1))),
            woff2_quality: woff2_quality.clamp(1, 11),
        })
    }

    pub fn catalog_count(&self) -> usize {
        self.fonts.len()
    }

    pub fn woff2_quality(&self) -> usize {
        self.woff2_quality
    }

    pub fn preprocessed_count(&self) -> usize {
        self.fonts
            .values()
            .filter(|f| matches!(f.face.get(), Some(Ok(_))))
            .count()
    }

    pub fn get_spec(&self, font_id: &str) -> Option<&FontSpec> {
        self.fonts.get(font_id).map(|m| &m.spec)
    }

    pub async fn subset_woff2(
        &self,
        font_id: &str,
        sorted_codepoints: Vec<u32>,
        vertical: bool,
    ) -> Result<Bytes, String> {
        let managed = self
            .fonts
            .get(font_id)
            .cloned()
            .ok_or_else(|| format!("unknown font '{font_id}'"))?;
        let permit = self
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| "worker semaphore closed".to_string())?;
        let quality = self.woff2_quality;

        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let face_res = managed.face.get_or_init(|| {
                let _guard = managed.init_lock.lock();
                PreprocessedFace::load(&managed.spec.source_path).map(Arc::new)
            });
            let face = face_res.as_ref().map_err(Clone::clone)?;
            face.subset_to_woff2(&sorted_codepoints, vertical, quality)
        })
        .await
        .map_err(|e| format!("subset worker panicked: {e}"))?
    }
}
