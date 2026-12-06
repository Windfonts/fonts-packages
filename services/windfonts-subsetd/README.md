# windfonts-subsetd

`windfonts-subsetd` 是面向标题、导航栏、品牌标识以及古籍书法艺术字（`<= 300` 去重字符）的轻量边缘按需子集裁剪服务。服务基于 Rust、`axum`、系统 `libharfbuzz-subset` 原生 FFI（启用 `hb_subset_preprocess` 预加速）与 `woff2` 构建，将单次百字级子集压缩至 `10–35 KB`，在边缘侧兼顾首屏响应速度、版权元数据完整性与防刷防穿透安全基线。

## 1. 五道安全与合规门禁

1. **字符集规范化（Canonicalization）**
   - 解析 UTF-8 `text` 参数，剔除控制字符（`U+0000..U+001F`、`U+007F..U+009F`）及非法 CESU-8 代理项字节序列。
   - 按 Unicode 码点升序排序并去重，生成确定性内容键 `sha256("<font_id>:<flags>:<sorted_codepoints_hex>")`。相同字符集合无论排列顺序或重复次数如何，均 100% 命中同一缓存对象。
2. **去重字数硬上限（默认 `<= 300`）**
   - 有效去重码点数为 `0` 或超过 `MAX_UNIQUE_CHARS`（默认 `300`）时，直接返回 `400 Bad Request` 与 JSON 降级提示（`"fallback": "static_slices"`），拒绝动态裁剪长篇正文。
3. **HMAC-SHA256 轻签名验签、IP 令牌桶限流与单飞合并（Single-Flight）**
   - 配置 `SUBSETD_HMAC_SECRET` 时强制校验 `sig` 与可选过期时间戳 `exp`；未配置密钥时仅作本地开发调试并输出告警日志。
   - 按客户端 IP（依次读取 `X-Real-IP`、`X-Forwarded-For` 首地址、`SocketAddr`）执行内存令牌桶限流，超限返回 `429 Too Many Requests` 与 `Retry-After` 响应头。
   - 相同缓存键的并发冷请求通过 Single-Flight 合并，同一时刻仅执行 1 次底层裁剪。
4. **受控两级缓存与强缓存响应头**
   - 内建按字节数与条目数双上限控制的内存 LRU 缓存（默认 `256 MB` / `4096` 条），可选开启独立配额上限的本地磁盘缓存目录（生产默认 `2 GB`）。
   - 成功响应统一携带 `Content-Type`、`Cache-Control: public, max-age=31536000, immutable`、`Access-Control-Allow-Origin: *`、`ETag: "<hash16>"`、`X-Subset-Chars`、`X-Subset-Cache: HIT|MISS`、`X-Subset-Ms`。
5. **OFL 版权 `name` 表与分层 OpenType 特性保留**
   - 强制保留 `name` 表关键版权与许可字段：`Name ID 0, 1, 2, 4, 5, 6, 13, 14`。
   - 默认保留字距与标点挤压特性（`kern`、`palt`）并剥离横排无用的竖排替换表；传入 `vertical=1` 时额外保留 `vert`、`vrt2`、`vpal`、`vhal` 以支持古籍竖排。
   - 字体目录通过外部 JSON（`SUBSETD_CATALOG_PATH`）白名单映射加载，校验文件魔数与基准目录边界，拦截 `..` 与编码分隔符路径穿越。

## 2. HMAC-SHA256 签名互操作规范（PHP 逐字节一致）

规范化待签名载荷格式：

```text
canonical_payload = "<font>|<sorted_hex>|<exp>"
```

字段定义：
- `<font>`：URL 路径中的 `font_id`（如 `syhtcn`、`syhtcjk`）。
- `<sorted_hex>`：输入文本过滤控制字符、去重、按 Unicode 码点升序排列后，每个码点格式化为至少 4 位小写十六进制（`%04x`，超出 `0xFFFF` 的扩展区按实际位数小写输出），以英文逗号 `,` 连接，例如 `"文风2026"` 对应 `0030,0032,0036,6587,98ce`。服务端同时兼容未补零小写 `dechex` 序列（`30,32,36,6587,98ce`）。
- `<exp>`：Unix 秒级过期时间戳整数字符串（如 `1796550000`）；未传 `exp` 参数时为空字符串 `""`。

PHP 端生成签名示例（与服务端 `src/auth.rs` 完全一致）：

```php
<?php
function windfonts_sign_subset(string $fontId, string $text, string $secret, ?int $exp = null): array {
    $chars = preg_split('//u', $text, -1, PREG_SPLIT_NO_EMPTY) ?: [];
    $cps = [];
    foreach ($chars as $ch) {
        $cp = mb_ord($ch, 'UTF-8');
        if ($cp === false || $cp <= 0x1F || ($cp >= 0x7F && $cp <= 0x9F)) {
            continue;
        }
        $cps[$cp] = true;
    }
    $sorted = array_keys($cps);
    sort($sorted, SORT_NUMERIC);
    $sortedHex = implode(',', array_map(static fn(int $cp): string => sprintf('%04x', $cp), $sorted));
    $expStr = $exp !== null ? (string) $exp : '';
    $payload = $fontId . '|' . $sortedHex . '|' . $expStr;
    return [
        'sig' => hash_hmac('sha256', $payload, $secret),
        'exp' => $expStr,
        'sorted_hex' => $sortedHex,
    ];
}
```

## 3. HTTP 接口清单

- `GET /healthz`：返回 `200 OK` JSON，包含已加载字体数、预加速实例数、当前内存与磁盘缓存用量及 HMAC 启用状态。
- `GET /metrics`：返回 Prometheus 文本格式指标（总请求数、缓存命中与未命中、Single-Flight 合并数、`400/403/404/429/500` 拦截计数、裁剪耗时直方图与缓存字节数）。
- `GET /subset/{font_id}.woff2?text=...&sig=...&exp=...&vertical=0`：返回裁剪后的 `.woff2` 二进制流。
- `GET /subset/{font_id}/css?text=...&family=...&sig=...&exp=...&vertical=0`：返回含授权许可注释、`font-display: swap` 与紧凑 `unicode-range` 的单条 `@font-face` 样式表。

## 4. 环境变量配置

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `SUBSETD_BIND_ADDR` | `127.0.0.1:8787`（生产推荐 `127.0.0.1:18991`） | HTTP 监听地址与端口 |
| `SUBSETD_CATALOG_PATH` | `catalog.example.json` | 字体白名单 JSON 清单路径 |
| `MAX_UNIQUE_CHARS` | `300` | 单次请求允许的最大去重码点数 |
| `SUBSETD_HMAC_SECRET` | 未设置（开发模式） | 开启 HMAC-SHA256 验签的共享密钥 |
| `SUBSETD_RATE_LIMIT_RPS` | `20.0` | 单 IP 每秒令牌补充速率 |
| `SUBSETD_RATE_LIMIT_BURST` | `40.0` | 单 IP 突发令牌桶上限 |
| `SUBSETD_MEM_CACHE_MAX_BYTES` | `268435456` (256 MB) | 内存 LRU 缓存最大字节数 |
| `SUBSETD_MEM_CACHE_MAX_ENTRIES` | `4096` | 内存 LRU 缓存最大条目数 |
| `SUBSETD_DISK_CACHE_DIR` | 未启用 | 可选二级磁盘缓存目录 |
| `SUBSETD_DISK_CACHE_MAX_BYTES` | `2147483648` (2 GB) | 二级磁盘缓存最大字节配额 |
| `SUBSETD_WOFF2_QUALITY` | `5` | WOFF2 Brotli 压缩等级（`1..=11`） |
| `SUBSETD_WORKER_CONCURRENCY` | CPU 核心数 | 并发裁剪工作线程信号量上限 |

## 5. 全量动态字体目录生成器（`scripts/generate-catalog.py`）

`scripts/generate-catalog.py` 基于 Python 标准库编写，扫描源字体根目录并校验 SFNT 文件头魔数（`\x00\x01\x00\x00`、`OTTO`、`ttcf`、`true`）、文件可读性与目录边界，自动跳过非 SFNT 文件（如 Git LFS 指针或 `.bdf` 点阵字库）并拒绝符号链接越界与 `..` 路径穿越。

```bash
# 运行内置安全与冲突回归自检
python3 scripts/generate-catalog.py --self-test

# 结合 metadata/font-mapping.json 生成容器挂载用全量目录（容器内字体路径为 /data/fonts）
sudo mkdir -p /etc/windfonts-subsetd
python3 scripts/generate-catalog.py \
  --fonts-dir /srv/windfonts/fonts \
  --runtime-base-dir /data/fonts \
  --mapping /srv/windfonts/metadata/font-mapping.json \
  --preload-list syhtcn,syhtcjk \
  --output /etc/windfonts-subsetd/catalog.json

# 离线校验已生成的 catalog.json（容器目录可通过 --fonts-dir 指定宿主机实际字体路径）
python3 scripts/generate-catalog.py \
  --verify-catalog /etc/windfonts-subsetd/catalog.json \
  --fonts-dir /srv/windfonts/fonts
```

常用参数说明：
- `--preload-list`：接收逗号分隔的字体标识或 JSON 文件路径（数组 `["slug1", ...]` 或 `{"preload": [...]}`），仅对指定高频字库开启启动预加速，脚本内不写死任何固定字库。
- `--slug-case {lower,preserve}`：默认 `lower` 输出全小写标识（与 `wpfonts` 前端请求路径一致），保留磁盘真实大小写相对路径以兼容 Linux 大小写敏感文件系统。
- `--on-conflict {error,disambiguate}`：默认 `error` 遇到归一化同名冲突立即报错退出；设为 `disambiguate` 时自动追加 `-2`、`-3` 后缀消歧。

## 6. Linux 生产部署（Ubuntu / Debian `x86_64` 与 `arm64`）

`deploy/` 目录提供容器化与裸机双模式部署清单：
- `deploy/Dockerfile`：`rust:1-bookworm` 多阶段编译，`debian:bookworm-slim` 最小运行时（仅含 `libharfbuzz-subset0`、`ca-certificates`、`curl`），以非特权用户 `subsetd`（UID `10001`）运行，内置 `http://127.0.0.1:18991/healthz` 健康探针。
- `deploy/docker-compose.yml`：只读根文件系统、`cap_drop: ALL`、`1 GB` 内存与 `2 CPU` 配额、JSON 日志轮转，宿主机端口严格绑定 `127.0.0.1:18991:18991` 回环（不暴露 `0.0.0.0`），源字体目录只读挂载至 `/data/fonts:ro`，独立缓存卷挂载至 `/var/cache/windfonts-subsetd`。
- `deploy/windfonts-subsetd.service`：裸机 `systemd` 单元，启用 `ProtectSystem=strict`、`ReadOnlyPaths`、`MemoryMax=1G`。
- `deploy/.env.example`：完整环境变量模板（不含真实密钥）。

### 6.1 Docker Compose 快速启动（推荐）

```bash
# 1. 生成生产 catalog.json
sudo mkdir -p /etc/windfonts-subsetd
python3 scripts/generate-catalog.py \
  --fonts-dir /srv/windfonts/fonts \
  --runtime-base-dir /data/fonts \
  --output /etc/windfonts-subsetd/catalog.json

# 2. 配置环境变量并填入 openssl rand -hex 32 生成的共享密钥
cd deploy
cp .env.example .env
chmod 600 .env
# 编辑 .env 设置 HOST_FONTS_DIR、HOST_CATALOG_PATH 与 SUBSETD_HMAC_SECRET

# 3. 构建并后台启动，验证本机回环健康检查
docker compose up -d --build
curl -fsS http://127.0.0.1:18991/healthz
```

### 6.2 裸机 Systemd 部署

```bash
sudo apt-get update && sudo apt-get install -y build-essential cmake pkg-config libharfbuzz-dev libharfbuzz-subset0 curl
cargo build --release --locked
sudo install -m 0755 target/release/windfonts-subsetd /usr/local/bin/windfonts-subsetd

sudo useradd --system --home-dir /var/cache/windfonts-subsetd --no-create-home --shell /usr/sbin/nologin subsetd || true
sudo mkdir -p /etc/windfonts-subsetd /data/fonts
sudo install -m 0600 deploy/.env.example /etc/windfonts-subsetd/subsetd.env
# 编辑 /etc/windfonts-subsetd/subsetd.env 设置 SUBSETD_HMAC_SECRET，并用 generate-catalog.py 生成 /etc/windfonts-subsetd/catalog.json

sudo install -m 0644 deploy/windfonts-subsetd.service /etc/systemd/system/windfonts-subsetd.service
sudo systemctl daemon-reload
sudo systemctl enable --now windfonts-subsetd
curl -fsS http://127.0.0.1:18991/healthz
```

### 6.3 本机 OpenResty 反向代理参考片段

```nginx
upstream windfonts_subsetd_backend {
    server 127.0.0.1:18991;
    keepalive 32;
}

location ^~ /subset/ {
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_pass http://windfonts_subsetd_backend;
}
```

## 7. 本地开发、测试与基准压测

```bash
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"
export PKG_CONFIG_PATH="/opt/homebrew/lib/pkgconfig"

# 运行全部 Rust 单元测试与集成测试
cargo test --locked --all-targets

# 编译 Release 二进制并执行实测压测套件
cargo build --release --locked
python3 bench/run_bench.py
```
