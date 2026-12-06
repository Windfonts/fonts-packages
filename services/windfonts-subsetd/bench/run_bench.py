#!/usr/bin/env python3
"""Benchmark and adversarial verification suite for windfonts-subsetd."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from fontTools.ttLib import TTFont
import hashlib, hmac, http.client, io, json, math, os, random, shutil, subprocess, tempfile, threading, time, urllib.parse

WORKTREE = Path(__file__).resolve().parent.parent
BINARY = WORKTREE / "target" / "release" / "windfonts-subsetd"
FONTS_DIR = Path("/Users/feibisi-studio/Projects/fonts-packages/fonts")
SECRET = "windfonts-lane-b-bench-hmac-2026"

STATIC_BASELINES_KB = {
    "Syhtcjk": {"raw_mb": 15.79, "baseline_70k": 1625.6, "b3_freq_35k": 1111.9},
    "syhtcn": {"raw_mb": 8.04, "baseline_70k": 898.7, "b3_freq_35k": 649.5},
    "Ddjbt": {"raw_mb": 2.03, "baseline_70k": 566.0, "b3_freq_35k": 371.0},
}

TITLE_SEED = (
    "WindFonts 2026 文风字体边缘子集服务：首页导航、产品概览、开源许可、技术文档、字体目录、价格方案、控制台登录！"
    "在现代中文网页设计里，文章主标题、栏目横幅、品牌标语与古籍艺术字通常仅包含数十至百余个不重复字符，按需动态裁剪可显著减少首屏等待与回源流量。"
    "的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十之进着等部度家电力里如水化高自"
    "二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此"
    "变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运"
    "农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速"
)


def _build_pool() -> str:
    chars = list(dict.fromkeys(TITLE_SEED))
    for hi in range(0xB0, 0xD8):
        for lo in range(0xA1, 0xFE):
            try:
                ch = bytes([hi, lo]).decode("gb2312")
                if ch not in chars:
                    chars.append(ch)
            except UnicodeDecodeError:
                pass
    return "".join(chars)


CHAR_POOL = _build_pool()


def canonical_sorted_hex(text: str) -> str:
    cps = sorted({ord(c) for c in text if not (ord(c) <= 0x1F or 0x7F <= ord(c) <= 0x9F)})
    return ",".join(f"{cp:04x}" for cp in cps)


def sign_query(font_id: str, text: str, exp: int, vertical: int = 0) -> str:
    s_hex = canonical_sorted_hex(text)
    sig = hmac.new(SECRET.encode(), f"{font_id}|{s_hex}|{exp}".encode(), hashlib.sha256).hexdigest()
    q = urllib.parse.urlencode({"text": text, "sig": sig, "exp": str(exp), "vertical": str(vertical)})
    return f"/subset/{font_id}.woff2?{q}"


def make_unique_sample(length: int, seed_idx: int) -> str:
    rng = random.Random(10000 + length * 131 + seed_idx)
    head_pool = list(CHAR_POOL[:380])
    rng.shuffle(head_pool)
    chosen, seen = [], set()
    for ch in f"WindFonts {2020 + (seed_idx % 9)}：" + "".join(head_pool) + CHAR_POOL[380:]:
        if ch not in seen:
            seen.add(ch)
            chosen.append(ch)
            if len(chosen) == length:
                break
    return "".join(chosen)


def summarize_ms(values: list[float]) -> dict[str, float]:
    s = sorted(values)
    pct = lambda p: s[min(len(s) - 1, max(0, math.ceil(len(s) * p / 100.0) - 1))] if s else 0.0
    return {
        "p50": round(pct(50), 2),
        "p95": round(pct(95), 2),
        "p99": round(pct(99), 2),
        "mean": round(sum(s) / max(1, len(s)), 2),
    }


def extract_metric(prom_text: str, name: str) -> int:
    for line in prom_text.splitlines():
        if line.startswith(name + " "):
            return int(float(line.split()[1]))
    return 0


class ServerHandle:
    def __init__(self, port: int, catalog_path: Path, disk_dir: Path, rps: float, burst: float):
        self.port = port
        env = os.environ.copy()
        env.update(
            {
                "SUBSETD_BIND_ADDR": f"127.0.0.1:{port}",
                "SUBSETD_CATALOG_PATH": str(catalog_path),
                "SUBSETD_HMAC_SECRET": SECRET,
                "SUBSETD_RATE_LIMIT_RPS": str(rps),
                "SUBSETD_RATE_LIMIT_BURST": str(burst),
                "SUBSETD_DISK_CACHE_DIR": str(disk_dir),
                "SUBSETD_WOFF2_QUALITY": "5",
                "MAX_UNIQUE_CHARS": "300",
            }
        )
        self.proc = subprocess.Popen(
            [str(BINARY)], cwd=str(WORKTREE), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        )
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            try:
                c = http.client.HTTPConnection("127.0.0.1", port, timeout=1.0)
                c.request("GET", "/healthz")
                r = c.getresponse()
                r.read()
                c.close()
                if r.status == 200:
                    return
            except OSError:
                time.sleep(0.05)
        raise RuntimeError(f"windfonts-subsetd failed to start on port {port}")

    def stop(self) -> None:
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)


def http_get(conn: http.client.HTTPConnection, uri: str, ip: str = "198.51.100.10") -> tuple[int, dict, bytes, float]:
    t0 = time.perf_counter()
    conn.request("GET", uri, headers={"X-Real-IP": ip})
    r = conn.getresponse()
    body = r.read()
    dt = (time.perf_counter() - t0) * 1000.0
    return r.status, {k.lower(): v for k, v in r.getheaders()}, body, dt


def run_size_and_latency_matrix(port: int, exp: int) -> tuple[list[dict], dict]:
    rows: list[dict] = []
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
    for fid in ("Syhtcjk", "syhtcn", "Ddjbt"):
        http_get(conn, sign_query(fid, "预热连接", exp))

    for fid in ("Syhtcjk", "syhtcn", "Ddjbt"):
        for n_chars in (30, 100, 250):
            cold_times, warm_times, sizes = [], [], []
            last_body = b""
            for idx in range(24):
                uri = sign_query(fid, make_unique_sample(n_chars, idx + n_chars * 10), exp)
                st1, h1, body, dt_cold = http_get(conn, uri)
                assert st1 == 200 and h1.get("x-subset-cache") == "MISS"
                cold_times.append(dt_cold)
                sizes.append(len(body))
                last_body = body

                st2, h2, _, dt_warm = http_get(conn, uri)
                assert st2 == 200 and h2.get("x-subset-cache") == "HIT"
                warm_times.append(dt_warm)

            tt = TTFont(io.BytesIO(last_body))
            avg_kb = round((sum(sizes) / len(sizes)) / 1024.0, 2)
            b70 = STATIC_BASELINES_KB[fid]["baseline_70k"]
            b35 = STATIC_BASELINES_KB[fid]["b3_freq_35k"]
            rows.append(
                {
                    "font_id": fid,
                    "chars": n_chars,
                    "woff2_kb": avg_kb,
                    "glyphs": len(tt.getGlyphOrder()),
                    "name_ids": sorted({r.nameID for r in tt["name"].names}),
                    "save_vs_70k_pct": round((1.0 - avg_kb / b70) * 100.0, 2),
                    "save_vs_35k_pct": round((1.0 - avg_kb / b35) * 100.0, 2),
                    "cold_ms": summarize_ms(cold_times),
                    "warm_ms": summarize_ms(warm_times),
                }
            )

    _, _, v_body, _ = http_get(conn, sign_query("syhtcn", "古籍竖排标点测试：《文风聚珍》！（甲子年）", exp, vertical=1))
    v_tt = TTFont(io.BytesIO(v_body))
    v_gsub = sorted({r.FeatureTag for r in v_tt["GSUB"].table.FeatureList.FeatureRecord})
    conn.close()
    return rows, {"vertical_kb": round(len(v_body) / 1024.0, 2), "vertical_gsub": v_gsub}


def run_concurrency_50(port: int, exp: int) -> dict:
    cm = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
    _, _, m_before, _ = http_get(cm, "/metrics")
    before_exec = extract_metric(m_before.decode(), "windfonts_subsetd_subset_executions_total")

    sf_uri = sign_query("Syhtcjk", make_unique_sample(100, 901), exp)
    barrier = threading.Barrier(50)

    def sf_worker(wid: int) -> float:
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
        c.connect()
        barrier.wait()
        st, _, body, dt = http_get(c, sf_uri, f"192.0.2.{wid + 1}")
        c.close()
        assert st == 200 and body[:4] == b"wOF2"
        return dt

    with ThreadPoolExecutor(max_workers=50) as pool:
        sf_lat = list(pool.map(sf_worker, range(50)))

    _, _, m_after, _ = http_get(cm, "/metrics")
    cm.close()
    exec_delta = extract_metric(m_after.decode(), "windfonts_subsetd_subset_executions_total") - before_exec

    mixed_uris = [sign_query("syhtcn", make_unique_sample(100, 950 + i), exp) for i in range(25)]
    tlocal = threading.local()

    def mixed_worker(idx: int) -> float:
        if not hasattr(tlocal, "conn"):
            tlocal.conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
        st, _, _, dt = http_get(tlocal.conn, mixed_uris[idx % len(mixed_uris)], f"198.51.100.{(idx % 50) + 1}")
        assert st == 200
        return dt

    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=50) as pool:
        mixed_lat = list(pool.map(mixed_worker, range(500)))
    wall_sec = time.perf_counter() - t0

    cold50_uris = [sign_query("syhtcn", make_unique_sample(100, 1100 + i), exp) for i in range(50)]
    barrier2 = threading.Barrier(50)

    def cold50_worker(idx: int) -> float:
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
        c.connect()
        barrier2.wait()
        st, _, _, dt = http_get(c, cold50_uris[idx], f"203.0.113.{idx + 1}")
        c.close()
        assert st == 200
        return dt

    with ThreadPoolExecutor(max_workers=50) as pool:
        cold50_lat = list(pool.map(cold50_worker, range(50)))

    return {
        "singleflight_50": {"latency_ms": summarize_ms(sf_lat), "subset_executions": exec_delta},
        "mixed_50c_500req": {"latency_ms": summarize_ms(mixed_lat), "qps": round(500.0 / wall_sec, 1)},
        "pure_cold_50c": {"latency_ms": summarize_ms(cold50_lat)},
    }


def run_adversarial_suite(port: int, exp: int) -> dict:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
    rng = random.Random(20261206)
    allowed_200, blocked_429, retry_seen = 0, 0, False
    for _ in range(100):
        uri = sign_query("syhtcn", "".join(rng.sample(CHAR_POOL, 80)), exp)
        st, hdrs, _, _ = http_get(conn, uri, "198.51.100.250")
        if st == 200:
            allowed_200 += 1
        elif st == 429:
            blocked_429 += 1
            retry_seen = retry_seen or ("retry-after" in hdrs)

    legit_st, _, _, _ = http_get(conn, sign_query("syhtcn", "正常访客标题不受攻击影响", exp), "203.0.113.88")
    over_st, _, _, _ = http_get(conn, sign_query("syhtcn", "".join(chr(0x4E00 + i) for i in range(305)), exp), "203.0.113.89")
    nosig_st, _, _, _ = http_get(conn, "/subset/syhtcn.woff2?text=" + urllib.parse.quote("无签名"), "203.0.113.89")
    tamper_u = sign_query("syhtcn", "防篡改校验原文", exp).replace("text=", "text=" + urllib.parse.quote("恶意替换99"))
    tamper_st, _, _, _ = http_get(conn, tamper_u, "203.0.113.89")
    exp_st, _, _, _ = http_get(conn, sign_query("syhtcn", "过期测试", 1700000000), "203.0.113.89")
    trav_st, _, _, _ = http_get(conn, "/subset/..%2fetc%2fpasswd.woff2?text=a", "203.0.113.89")

    base_chars = list(make_unique_sample(60, 777))
    perm_hits = 0
    for idx in range(10):
        rng.shuffle(base_chars)
        _, hdrs, _, _ = http_get(conn, sign_query("Ddjbt", "".join(base_chars), exp), "203.0.113.90")
        if idx > 0 and hdrs.get("x-subset-cache") == "HIT":
            perm_hits += 1

    php_bin = shutil.which("php") or "/opt/homebrew/bin/php"
    php_status = None
    if os.path.exists(php_bin):
        php_sample = "文风PHP签名互操作验证2026"
        s_hex = canonical_sorted_hex(php_sample)
        php_sig = subprocess.check_output(
            [php_bin, "-r", f"echo hash_hmac('sha256', 'syhtcn|{s_hex}|{exp}', '{SECRET}');"], text=True
        ).strip()
        q = urllib.parse.urlencode({"text": php_sample, "sig": php_sig, "exp": str(exp)})
        php_status, _, _, _ = http_get(conn, f"/subset/syhtcn.woff2?{q}", "203.0.113.91")
    conn.close()

    return {
        "flood_100": {
            "allowed_200": allowed_200,
            "blocked_429": blocked_429,
            "retry_after_header": retry_seen,
            "legit_ip_status": legit_st,
        },
        "over_300_status": over_st,
        "missing_sig_status": nosig_st,
        "tampered_sig_status": tamper_st,
        "expired_sig_status": exp_st,
        "path_traversal_status": trav_st,
        "permutation_reorders_hit": f"{perm_hits}/9",
        "php_hmac_interop_status": php_status,
    }


def main() -> None:
    exp = int(time.time()) + 3600
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        cat_path = tmp_path / "catalog.json"
        cat_path.write_text(
            json.dumps(
                {
                    "base_dir": str(FONTS_DIR),
                    "fonts": {
                        "Syhtcjk": {"path": "Syhtcjk/Regular.ttf", "family": "wenfeng-syhtcjk", "preload": True},
                        "syhtcn": {"path": "syhtcn/SourceHanSansCN-Regular.otf", "family": "wenfeng-syhtcn", "preload": True},
                        "Ddjbt": {"path": "Ddjbt/Regular.ttf", "family": "wenfeng-ddjbt", "preload": True},
                    },
                }
            ),
            encoding="utf-8",
        )
        srv_perf = ServerHandle(18787, cat_path, tmp_path / "disk_perf", rps=5000.0, burst=5000.0)
        try:
            matrix_rows, vert_info = run_size_and_latency_matrix(18787, exp)
            conc_info = run_concurrency_50(18787, exp)
        finally:
            srv_perf.stop()

        srv_sec = ServerHandle(18788, cat_path, tmp_path / "disk_sec", rps=20.0, burst=25.0)
        try:
            sec_info = run_adversarial_suite(18788, exp)
        finally:
            srv_sec.stop()

    print(json.dumps({"matrix": matrix_rows, "vertical": vert_info, "concurrency_50": conc_info, "security": sec_info}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
