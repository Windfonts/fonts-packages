#!/usr/bin/env python3
"""Empirical WOFF2 quality Pareto sweep (q=5,7,8,9,11) across 4 real CJK fonts."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import http.client
import json
import math
import os
import random
import subprocess
import tempfile
import time
import urllib.parse
from pathlib import Path

WORKTREE = Path(__file__).resolve().parent.parent
BINARY = WORKTREE / "target" / "release" / "windfonts-subsetd"
FONTS_DIR = Path("/Users/feibisi-studio/Projects/fonts-packages/fonts")
SECRET = "windfonts-pareto-bench-hmac-2026"
DEFAULT_QUALITIES = (5, 7, 8, 9, 11)
CHAR_COUNTS = (30, 100, 300)
SAMPLES_PER_CELL = 20

FONT_CATALOG = {
    "syhtcjk": {"path": "Syhtcjk/Regular.ttf", "family": "wenfeng-syhtcjk", "preload": True},
    "syhtcn": {
        "path": "syhtcn/SourceHanSansCN-Regular.otf",
        "family": "wenfeng-syhtcn",
        "preload": True,
    },
    "albbpht": {"path": "Albbpht/Regular.ttf", "family": "wenfeng-albbpht", "preload": True},
    "ddjbt": {"path": "Ddjbt/Regular.ttf", "family": "wenfeng-ddjbt", "preload": True},
}

SEED_TEXT = (
    "WindFonts 2026 文风字体边缘精准子集服务：首页导航、产品概览、开源许可、技术文档、字体目录、价格方案、控制台登录！"
    "0123456789 ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz ¥$%.,:;()[]《》「」『』、"
    "在现代中文网页排版里，文章主标题、栏目横幅、品牌标语与古籍书法展示通常仅含数十至三百个不重复字符。"
    "的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十之进着等部度家电力里如水化高自"
    "二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此"
    "变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运"
    "农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速"
)


def build_char_pool() -> str:
    chars = list(dict.fromkeys(SEED_TEXT))
    for hi in range(0xB0, 0xD8):
        for lo in range(0xA1, 0xFE):
            try:
                ch = bytes([hi, lo]).decode("gb2312")
                if ch not in chars:
                    chars.append(ch)
            except UnicodeDecodeError:
                pass
    return "".join(chars)


CHAR_POOL = build_char_pool()


def canonical_sorted_hex(text: str) -> str:
    cps = set()
    for ch in text:
        cp = ord(ch)
        if cp == 0x00A0:
            cp = 0x0020
        if cp <= 0x1F or (0x7F <= cp <= 0x9F) or cp in (0x00AD, 0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF):
            continue
        cps.add(cp)
    return ",".join(f"{cp:04x}" for cp in sorted(cps))


def sign_uri(font_id: str, text: str, exp: int) -> str:
    s_hex = canonical_sorted_hex(text)
    sig = hmac.new(SECRET.encode(), f"{font_id}|{s_hex}|{exp}".encode(), hashlib.sha256).hexdigest()
    q = urllib.parse.urlencode({"text": text, "sig": sig, "exp": str(exp)})
    return f"/subset/{font_id}.woff2?{q}"


def make_sample(length: int, idx: int) -> str:
    rng = random.Random(20261206 + length * 977 + idx * 31)
    prefix = f"WF{20 + (idx % 70)}："
    pool = [c for c in CHAR_POOL if c not in prefix]
    picked = rng.sample(pool[:900], length)
    out, seen = [], set()
    for ch in prefix + "".join(picked) + "".join(pool):
        if ch not in seen:
            seen.add(ch)
            out.append(ch)
            if len(out) == length:
                break
    return "".join(out)


def pct(sorted_vals: list[float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = min(len(sorted_vals) - 1, max(0, math.ceil(len(sorted_vals) * p / 100.0) - 1))
    return round(sorted_vals[idx], 2)


def summarize(vals: list[float]) -> dict[str, float]:
    s = sorted(vals)
    return {
        "p50": pct(s, 50),
        "p95": pct(s, 95),
        "p99": pct(s, 99),
        "mean": round(sum(s) / max(1, len(s)), 2),
    }


def run_quality(quality: int, cat_path: Path, exp: int, port: int, font_ids: list[str]) -> list[dict]:
    env = os.environ.copy()
    env.update(
        {
            "SUBSETD_BIND_ADDR": f"127.0.0.1:{port}",
            "SUBSETD_CATALOG_PATH": str(cat_path),
            "SUBSETD_HMAC_SECRET": SECRET,
            "SUBSETD_RATE_LIMIT_RPS": "10000",
            "SUBSETD_RATE_LIMIT_BURST": "10000",
            "SUBSETD_WOFF2_QUALITY": str(quality),
            "MAX_UNIQUE_CHARS": "300",
        }
    )
    proc = subprocess.Popen(
        [str(BINARY)], cwd=str(WORKTREE), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    )
    try:
        for _ in range(200):
            if proc.poll() is not None:
                err = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
                raise RuntimeError(f"subsetd exited early ({proc.returncode}): {err}")
            try:
                c = http.client.HTTPConnection("127.0.0.1", port, timeout=2.0)
                c.request("GET", "/healthz")
                r = c.getresponse()
                data = json.loads(r.read().decode())
                c.close()
                if r.status == 200 and data.get("woff2_quality") == quality:
                    break
            except Exception:
                time.sleep(0.05)
        else:
            raise RuntimeError(f"server did not start for q={quality} on port {port}")

        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15.0)
        for fid in FONT_CATALOG:
            conn.request("GET", sign_uri(fid, "预热样本2026", exp))
            r = conn.getresponse()
            r.read()

        results = []
        for fid in font_ids:
            for n_chars in CHAR_COUNTS:
                http_ms, srv_ms, byte_sizes = [], [], []
                for idx in range(SAMPLES_PER_CELL):
                    uri = sign_uri(fid, make_sample(n_chars, idx), exp)
                    t0 = time.perf_counter()
                    conn.request("GET", uri, headers={"X-Real-IP": "198.51.100.7"})
                    resp = conn.getresponse()
                    body = resp.read()
                    dt = (time.perf_counter() - t0) * 1000.0
                    hdrs = {k.lower(): v for k, v in resp.getheaders()}
                    if resp.status != 200 or hdrs.get("x-subset-cache") != "MISS":
                        raise RuntimeError(
                            f"q={quality} {fid} n={n_chars} status={resp.status} hdrs={hdrs} body={body[:200]!r}"
                        )
                    assert body[:4] == b"wOF2"
                    http_ms.append(dt)
                    srv_ms.append(float(hdrs.get("x-subset-ms", "0")))
                    byte_sizes.append(len(body))
                avg_bytes = round(sum(byte_sizes) / len(byte_sizes), 1)
                results.append(
                    {
                        "quality": quality,
                        "font_id": fid,
                        "chars": n_chars,
                        "avg_bytes": avg_bytes,
                        "avg_kb": round(avg_bytes / 1024.0, 2),
                        "http_ms": summarize(http_ms),
                        "srv_ms": summarize(srv_ms),
                    }
                )
        conn.close()
        return results
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--qualities", default="5,7,8,9,11")
    ap.add_argument("--fonts", default="syhtcjk,syhtcn,albbpht,ddjbt")
    ap.add_argument("--output", default="/tmp/windfonts_subsetd_pareto_results.json")
    ap.add_argument("--append", action="store_true")
    args = ap.parse_args()
    qualities = [int(x) for x in args.qualities.split(",") if x.strip()]
    font_ids = [x.strip() for x in args.fonts.split(",") if x.strip()]

    exp = int(time.time()) + 3600
    out_path = Path(args.output)
    all_rows: list[dict] = (
        json.loads(out_path.read_text(encoding="utf-8")) if (args.append and out_path.exists()) else []
    )
    with tempfile.TemporaryDirectory() as tmp:
        cat_path = Path(tmp) / "catalog.json"
        cat_path.write_text(
            json.dumps({"base_dir": str(FONTS_DIR), "fonts": {k: FONT_CATALOG[k] for k in font_ids}}),
            encoding="utf-8",
        )
        for q in qualities:
            all_rows = [r for r in all_rows if not (r["quality"] == q and r["font_id"] in font_ids)]
            all_rows.extend(run_quality(q, cat_path, exp, 19200 + q, font_ids))

    out_path.write_text(json.dumps(all_rows, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"wrote {len(all_rows)} rows to {out_path}")


if __name__ == "__main__":
    main()
