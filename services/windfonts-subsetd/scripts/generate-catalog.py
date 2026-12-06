#!/usr/bin/env python3
"""Dynamic font catalog generator and verifier for windfonts-subsetd (pure stdlib)."""

from __future__ import annotations

import argparse, json, os, re, sys, tempfile
from pathlib import Path
from typing import Any

SLUG_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
CSS_FAMILY_RE = re.compile(r"^[A-Za-z0-9 _-]{1,64}$")
SFNT_MAGICS = (b"\x00\x01\x00\x00", b"OTTO", b"ttcf", b"true")
FONT_EXTS = (".ttf", ".otf", ".ttc", ".otc")


class CatalogError(Exception):
    pass


def has_unsafe_relpath(raw_path: str) -> bool:
    low = raw_path.lower()
    if not raw_path or "\x00" in raw_path or "\\" in raw_path:
        return True
    return any(t in low for t in ("%2e", "%2f", "%5c", "%00")) or (".." in Path(raw_path).parts)


def check_sfnt_file(file_path: Path, base_root: Path) -> Path:
    try:
        resolved = file_path.resolve(strict=True)
    except OSError as exc:
        raise CatalogError(f"unreadable font path '{file_path}': {exc}") from exc
    if not resolved.is_relative_to(base_root):
        raise CatalogError(f"path traversal escaped base_dir: '{file_path}' -> '{resolved}'")
    if not resolved.is_file():
        raise CatalogError(f"not a regular file: '{resolved}'")
    try:
        with resolved.open("rb") as fp:
            magic = fp.read(4)
    except OSError as exc:
        raise CatalogError(f"cannot read header '{resolved}': {exc}") from exc
    if magic not in SFNT_MAGICS:
        raise CatalogError(f"unsupported SFNT header {magic!r} in '{resolved}'")
    return resolved


def normalize_slug(raw: str, case_mode: str = "lower", max_len: int = 64) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "-", raw.strip()).strip("-_")
    cleaned = (cleaned.lower() if case_mode == "lower" else cleaned)[:max_len].rstrip("-_")
    if not SLUG_RE.fullmatch(cleaned):
        raise CatalogError(f"cannot normalize '{raw}' into a valid font slug")
    return cleaned


def parse_preload_spec(spec: str | None) -> set[str]:
    if not spec or not spec.strip():
        return set()
    raw, cand = spec.strip(), Path(spec.strip())
    if cand.is_file() or raw.endswith(".json"):
        if not cand.is_file():
            raise CatalogError(f"preload JSON file not found: '{raw}'")
        try:
            payload = json.loads(cand.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise CatalogError(f"invalid preload JSON '{raw}': {exc}") from exc
        seq = payload if isinstance(payload, list) else (
            (payload.get("preload") or payload.get("fonts")) if isinstance(payload, dict) else None
        )
        if not isinstance(seq, list):
            raise CatalogError(f"preload JSON '{raw}' must be a list or object with 'preload'")
        items = [str(x) for x in seq]
    else:
        items = [tok.strip() for tok in raw.split(",") if tok.strip()]
    out: set[str] = set()
    for item in items:
        tok = item.strip()
        tok = tok[8:] if tok.lower().startswith("wenfeng-") and len(tok) > 8 else tok
        if not SLUG_RE.fullmatch(tok):
            raise CatalogError(f"invalid preload font identifier: '{item}'")
        out.add(tok.lower())
    return out


def load_mapping_index(mapping_path: Path | None) -> dict[str, dict[str, Any]]:
    if mapping_path is None:
        return {}
    try:
        raw = json.loads(mapping_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise CatalogError(f"failed to load mapping '{mapping_path}': {exc}") from exc
    if not isinstance(raw, dict):
        raise CatalogError(f"mapping '{mapping_path}' root must be a JSON object")
    idx: dict[str, dict[str, Any]] = {}
    for key, val in raw.items():
        if isinstance(val, dict):
            idx[key.lower()] = val
            norm = str(val.get("normalized_name") or "").strip()
            if norm:
                idx[norm.lower()] = val
    return idx


def _stem_rank(path: Path) -> tuple[int, int, str]:
    stem = path.stem.lower()
    ext_rank = 0 if path.suffix.lower() == ".ttf" else (1 if path.suffix.lower() == ".otf" else 2)
    prio = 0 if stem == "regular" else (
        1 if stem.endswith(("-regular", "_regular")) else (
            2 if stem in ("normal", "book", "medium", "w400", "text", "variable") else 3
        )
    )
    return (prio, ext_rank, path.name.lower())


def choose_primary_file(valid_files: list[Path], mapping_entry: dict[str, Any] | None) -> Path:
    by_name = {p.name: p for p in valid_files}
    weights = (mapping_entry or {}).get("weights")
    if isinstance(weights, dict):
        ranked: list[tuple[int, str, str]] = []
        for w_key, w_val in weights.items():
            if not isinstance(w_val, dict):
                continue
            fname = str(((w_val.get("versions") or {}).get("original") or {}).get("file") or "").strip()
            if fname in by_name:
                w_low = str(w_val.get("weight_name") or w_key).lower()
                prio = 0 if (w_low == "regular" or w_val.get("font_weight") == 400) else (
                    1 if w_low in ("normal", "book", "medium", "text") else 2
                )
                ranked.append((prio, w_key.lower(), fname))
        if ranked:
            return by_name[sorted(ranked)[0][2]]
    return sorted(valid_files, key=_stem_rank)[0]


def register_slug(
    fonts_out: dict[str, dict[str, Any]], slug: str, entry: dict[str, Any], on_conflict: str
) -> str:
    if slug not in fonts_out:
        fonts_out[slug] = entry
        return slug
    if on_conflict == "error":
        raise CatalogError(f"slug conflict '{slug}': '{fonts_out[slug]['path']}' vs '{entry['path']}'")
    idx = 2
    while True:
        sfx = f"-{idx}"
        cand = f"{slug[: 64 - len(sfx)].rstrip('-_')}{sfx}"
        if cand not in fonts_out:
            fonts_out[cand] = {**entry, "family": f"wenfeng-{cand.lower()}"}
            return cand
        idx += 1


def _guard_symlink(path: Path, base_root: Path) -> None:
    if path.is_symlink() and not path.resolve(strict=False).is_relative_to(base_root):
        raise CatalogError(f"symlink escape rejected: '{path}'")


def build_catalog(
    fonts_dir: Path, *, runtime_base_dir: str | None = None, mapping_path: Path | None = None,
    preload_set: set[str] | None = None, case_mode: str = "lower",
    on_conflict: str = "error", include_weights: bool = False,
) -> tuple[dict[str, Any], dict[str, Any]]:
    try:
        base_root = fonts_dir.resolve(strict=True)
    except OSError as exc:
        raise CatalogError(f"cannot resolve fonts_dir '{fonts_dir}': {exc}") from exc
    if not base_root.is_dir():
        raise CatalogError(f"fonts_dir is not a directory: '{base_root}'")
    preload_lookup, mapping_idx = preload_set or set(), load_mapping_index(mapping_path)
    fonts_out: dict[str, dict[str, Any]] = {}
    stats: dict[str, Any] = {
        "scanned_dirs": 0, "loaded_fonts": 0, "preloaded_fonts": 0,
        "skipped_empty_or_non_sfnt_dirs": 0, "skipped_invalid_sfnt_files": [],
    }

    def add_entry(raw_slug: str, rel_path: str, raw_key: str = "") -> None:
        if has_unsafe_relpath(rel_path):
            raise CatalogError(f"unsafe relative path rejected: '{rel_path}'")
        slug = normalize_slug(raw_slug, case_mode=case_mode)
        is_pre = slug.lower() in preload_lookup or (bool(raw_key) and raw_key.lower() in preload_lookup)
        actual = register_slug(
            fonts_out, slug, {"path": rel_path, "family": f"wenfeng-{slug.lower()}", "preload": is_pre}, on_conflict
        )
        stats["loaded_fonts"] += 1
        stats["preloaded_fonts"] += int(fonts_out[actual]["preload"])

    for item in sorted(base_root.iterdir(), key=lambda p: p.name):
        if item.name.startswith((".", "_")):
            continue
        _guard_symlink(item, base_root)
        if item.is_file() and item.suffix.lower() in FONT_EXTS:
            try:
                check_sfnt_file(item, base_root)
                add_entry(item.stem, item.name, item.stem)
            except CatalogError as exc:
                if "traversal" in str(exc) or "conflict" in str(exc):
                    raise
                stats["skipped_invalid_sfnt_files"].append(item.name)
            continue
        if not item.is_dir():
            continue
        stats["scanned_dirs"] += 1
        valid_files: list[Path] = []
        for child in sorted(item.iterdir(), key=lambda p: p.name):
            if not child.name.startswith("."):
                _guard_symlink(child, base_root)
                if child.is_file() and child.suffix.lower() in FONT_EXTS:
                    try:
                        check_sfnt_file(child, base_root)
                        valid_files.append(child)
                    except CatalogError as exc:
                        if "traversal" in str(exc):
                            raise
                        stats["skipped_invalid_sfnt_files"].append(child.relative_to(base_root).as_posix())
        if not valid_files:
            stats["skipped_empty_or_non_sfnt_dirs"] += 1
            continue
        primary = choose_primary_file(valid_files, mapping_idx.get(item.name.lower()))
        add_entry(item.name, primary.relative_to(base_root).as_posix(), item.name)
        if include_weights and len(valid_files) > 1:
            for extra in valid_files:
                if extra != primary:
                    add_entry(f"{item.name}-{extra.stem}", extra.relative_to(base_root).as_posix())
    if not fonts_out:
        raise CatalogError(f"zero valid SFNT fonts discovered under '{base_root}'")
    return {"base_dir": runtime_base_dir.strip() if runtime_base_dir else str(base_root), "fonts": fonts_out}, stats


def verify_catalog_file(catalog_path: Path, fonts_dir_override: Path | None = None) -> dict[str, int]:
    try:
        payload = json.loads(catalog_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise CatalogError(f"cannot parse catalog '{catalog_path}': {exc}") from exc
    fonts = payload.get("fonts") if isinstance(payload, dict) else None
    if not isinstance(fonts, dict) or not fonts:
        raise CatalogError("catalog JSON must contain a non-empty 'fonts' object")
    raw_base = str(fonts_dir_override) if fonts_dir_override else str(payload.get("base_dir") or "")
    if not raw_base.strip():
        raise CatalogError("catalog missing non-empty 'base_dir'")
    try:
        base_root = Path(raw_base).resolve(strict=True)
    except OSError as exc:
        raise CatalogError(f"cannot resolve catalog base_dir '{raw_base}': {exc}") from exc
    preloaded = 0
    for font_id, spec in fonts.items():
        if not SLUG_RE.fullmatch(str(font_id)):
            raise CatalogError(f"invalid font_id '{font_id}'")
        if isinstance(spec, str):
            rel_path, family, preload = spec, f"wenfeng-{font_id.lower()}", False
        elif isinstance(spec, dict) and isinstance(spec.get("preload", False), bool):
            rel_path, family, preload = str(spec.get("path") or ""), str(spec.get("family") or f"wenfeng-{font_id.lower()}"), spec.get("preload", False)
        else:
            raise CatalogError(f"invalid entry spec for '{font_id}'")
        if has_unsafe_relpath(rel_path) or Path(rel_path).is_absolute():
            raise CatalogError(f"unsafe or absolute font path for '{font_id}': '{rel_path}'")
        if not CSS_FAMILY_RE.fullmatch(family):
            raise CatalogError(f"invalid CSS family '{family}' for '{font_id}'")
        check_sfnt_file(base_root / rel_path, base_root)
        preloaded += int(preload)
    return {"verified_fonts": len(fonts), "preloaded_fonts": preloaded}


def _expect_error(fn: Any) -> None:
    try:
        fn()
    except CatalogError:
        return
    raise AssertionError("expected CatalogError")


def run_self_test() -> None:
    with tempfile.TemporaryDirectory() as tmp_str:
        tmp, fonts = Path(tmp_str), Path(tmp_str) / "fonts"
        for sub in ("AlphaSans", "beta.serif", "lfs_broken", "_staging_skip"):
            (fonts / sub).mkdir(parents=True)
        (fonts / "AlphaSans" / "Bold.ttf").write_bytes(b"\x00\x01\x00\x00" + b"\x00" * 32)
        (fonts / "AlphaSans" / "Regular.otf").write_bytes(b"OTTO" + b"\x00" * 32)
        (fonts / "beta.serif" / "Main.otf").write_bytes(b"OTTO" + b"\x00" * 32)
        (fonts / "lfs_broken" / "Regular.ttf").write_bytes(b"version https://git-lfs.github.com")
        (fonts / "_staging_skip" / "Regular.ttf").write_bytes(b"\x00\x01\x00\x00" + b"\x00" * 32)
        mp, pj = tmp / "mapping.json", tmp / "preload.json"
        mp.write_text(json.dumps({"AlphaSans": {"weights": {"Regular": {"font_weight": 400, "versions": {"original": {"file": "Regular.otf"}}}}}}), encoding="utf-8")
        pj.write_text(json.dumps(["AlphaSans"]), encoding="utf-8")
        cat, st = build_catalog(fonts, mapping_path=mp, preload_set=parse_preload_spec(str(pj)))
        assert st["loaded_fonts"] == 2 and st["preloaded_fonts"] == 1 and cat["fonts"]["alphasans"]["path"] == "AlphaSans/Regular.otf"
        assert parse_preload_spec("wenfeng-alphasans,beta-serif") == {"alphasans", "beta-serif"}
        cat_file = tmp / "catalog.json"
        cat_file.write_text(json.dumps(cat), encoding="utf-8")
        assert verify_catalog_file(cat_file)["verified_fonts"] == 2
        (fonts / "beta@serif").mkdir()
        (fonts / "beta@serif" / "Regular.ttf").write_bytes(b"ttcf" + b"\x00" * 32)
        _expect_error(lambda: build_catalog(fonts, on_conflict="error"))
        cat_dis, _ = build_catalog(fonts, on_conflict="disambiguate")
        assert "beta-serif" in cat_dis["fonts"] and "beta-serif-2" in cat_dis["fonts"]
        bad = tmp / "bad.json"
        bad.write_text(json.dumps({"base_dir": str(fonts), "fonts": {"x": "../a.ttf"}}), encoding="utf-8")
        _expect_error(lambda: verify_catalog_file(bad))
        outside = tmp / "outside.ttf"
        outside.write_bytes(b"\x00\x01\x00\x00" + b"\x00" * 32)
        (fonts / "AlphaSans" / "escape.ttf").symlink_to(outside)
        _expect_error(lambda: build_catalog(fonts, on_conflict="disambiguate"))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Generate or verify windfonts-subsetd catalog.json")
    ap.add_argument("--fonts-dir", type=Path, help="Source fonts root directory")
    ap.add_argument("--output", "-o", type=Path, help="Output catalog.json path ('-' for stdout)")
    ap.add_argument("--runtime-base-dir", help="Override base_dir written into catalog.json")
    ap.add_argument("--mapping", type=Path, help="Optional metadata/font-mapping.json path")
    ap.add_argument("--preload-list", help="Comma-separated font slugs or JSON file path")
    ap.add_argument("--slug-case", choices=("lower", "preserve"), default="lower")
    ap.add_argument("--on-conflict", choices=("error", "disambiguate"), default="error")
    ap.add_argument("--include-weights", action="store_true", help="Emit extra weight slugs")
    ap.add_argument("--verify-catalog", type=Path, help="Verify an existing catalog.json")
    ap.add_argument("--self-test", action="store_true", help="Run built-in safety self-tests")
    args = ap.parse_args(argv)
    try:
        if args.self_test:
            run_self_test()
            print("self-test passed: slug, preload, SFNT magic, conflict, and traversal guards ok")
            return 0
        if args.verify_catalog:
            print(json.dumps({"status": "ok", **verify_catalog_file(args.verify_catalog, args.fonts_dir)}))
            return 0
        if not args.fonts_dir:
            ap.error("--fonts-dir is required unless --self-test or --verify-catalog is set")
        catalog, stats = build_catalog(
            args.fonts_dir, runtime_base_dir=args.runtime_base_dir, mapping_path=args.mapping,
            preload_set=parse_preload_spec(args.preload_list), case_mode=args.slug_case,
            on_conflict=args.on_conflict, include_weights=args.include_weights,
        )
        serialized = json.dumps(catalog, indent=2, ensure_ascii=False) + "\n"
        if args.output is None or str(args.output) == "-":
            sys.stdout.write(serialized)
        else:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            tmp_out = args.output.with_suffix(args.output.suffix + ".tmp")
            tmp_out.write_text(serialized, encoding="utf-8")
            os.replace(tmp_out, args.output)
            print(json.dumps({"status": "ok", "output": str(args.output), "loaded_fonts": stats["loaded_fonts"], "preloaded_fonts": stats["preloaded_fonts"], "skipped_dirs": stats["skipped_empty_or_non_sfnt_dirs"], "skipped_invalid_sfnt": len(stats["skipped_invalid_sfnt_files"])}, ensure_ascii=False))
        return 0
    except CatalogError as err:
        print(f"error: {err}", file=sys.stderr)
        return 2

if __name__ == "__main__":
    raise SystemExit(main())
