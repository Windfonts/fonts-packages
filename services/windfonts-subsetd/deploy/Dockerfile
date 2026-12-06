# syntax=docker/dockerfile:1
# Build context: services/windfonts-subsetd/
# Example: docker build -f deploy/Dockerfile -t windfonts-subsetd:0.1.0 .

FROM rust:1-bookworm AS builder

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        cmake \
        g++ \
        libharfbuzz-dev \
        pkg-config \
        zlib1g-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src

# Pre-build Cargo dependencies for fast incremental rebuilds
COPY Cargo.toml Cargo.lock build.rs ./
RUN mkdir -p src \
    && printf "pub fn _dep_probe() {}\n" > src/lib.rs \
    && printf "fn main() {}\n" > src/main.rs \
    && cargo build --release --locked \
    && rm -rf src \
        target/release/windfonts-subsetd \
        target/release/deps/windfonts_subsetd* \
        target/release/deps/libwindfonts_subsetd*

COPY src ./src
RUN cargo build --release --locked --bin windfonts-subsetd \
    && strip target/release/windfonts-subsetd

FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        libharfbuzz-subset0 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 subsetd \
    && useradd --system --uid 10001 --gid subsetd \
        --home-dir /var/cache/windfonts-subsetd \
        --no-create-home \
        --shell /usr/sbin/nologin \
        subsetd \
    && mkdir -p /data/fonts /etc/windfonts-subsetd /var/cache/windfonts-subsetd \
    && chown -R subsetd:subsetd /var/cache/windfonts-subsetd

COPY --from=builder /src/target/release/windfonts-subsetd /usr/local/bin/windfonts-subsetd

ENV SUBSETD_BIND_ADDR=0.0.0.0:18991 \
    SUBSETD_CATALOG_PATH=/etc/windfonts-subsetd/catalog.json \
    SUBSETD_DISK_CACHE_DIR=/var/cache/windfonts-subsetd \
    SUBSETD_DISK_CACHE_MAX_BYTES=2147483648 \
    MAX_UNIQUE_CHARS=300 \
    RUST_LOG=windfonts_subsetd=info

VOLUME ["/var/cache/windfonts-subsetd"]
EXPOSE 18991

USER subsetd:subsetd
WORKDIR /var/cache/windfonts-subsetd

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
    CMD ["curl", "-fsS", "http://127.0.0.1:18991/healthz"]

ENTRYPOINT ["/usr/local/bin/windfonts-subsetd"]
