#!/usr/bin/env bash
# Runs cargo inside Ubuntu 20.04 so binaries run on 20.04+ (glibc 2.31),
# caching the cargo registry in a named volume.
#   docker/build-linux.sh                  # cargo build --release
#   docker/build-linux.sh test -p hiday-core
set -euo pipefail
cd "$(dirname "$0")/.."
[ $# -eq 0 ] && set -- build --release
docker build -q -t hiday-rs-focal -f docker/focal.Dockerfile docker >/dev/null
# Runs as root (the registry volume is root-owned), then hands target/ back.
docker run --rm \
  -v "$PWD":/src \
  -v hiday-rs-cargo-registry:/opt/cargo/registry \
  -e CARGO_TARGET_DIR=/src/target/focal \
  hiday-rs-focal bash -c 'cargo "$@"; status=$?; chown -R '"$(id -u):$(id -g)"' target Cargo.lock; exit $status' _ "$@"
