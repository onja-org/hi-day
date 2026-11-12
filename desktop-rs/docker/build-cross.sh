#!/usr/bin/env bash
# Runs cargo for Windows or macOS from Linux, in docker/cross.Dockerfile.
#   docker/build-cross.sh win build --release      # target/cross/x86_64-pc-windows-gnu/release/hiday.exe
#   docker/build-cross.sh win test -p hiday-core   # unit tests, run under Wine
#   docker/build-cross.sh mac check                # type-checks aarch64-apple-darwin (no link)
# Under Wine, chrono can't read the machine's zone rules (GetTimeZoneInformationForYear),
# so two tests that use the local day fail there and only there; skip them:
#   docker/build-cross.sh win test -p hiday-core -- --skip day::tests::follows_the_organisation --skip power_on::tests::due_spends
set -euo pipefail
cd "$(dirname "$0")/.."
os=${1:?win or mac}; shift
[ $# -eq 0 ] && set -- build --release
case $os in
  win) target=x86_64-pc-windows-gnu; extra=() ;;
  mac) target=aarch64-apple-darwin
       # zig is the C compiler for build scripts (sqlite, ring); its bundled
       # macOS libc headers are enough to compile, not to link frameworks.
       extra=(-e "CC_aarch64_apple_darwin=/src/docker/zigcc-mac" -e "AR_aarch64_apple_darwin=/src/docker/zigar") ;;
  *) echo "win or mac" >&2; exit 2 ;;
esac
docker build -q -t hiday-rs-cross -f docker/cross.Dockerfile docker >/dev/null
docker run --rm \
  -v "$PWD":/src \
  -v hiday-rs-cargo-registry:/opt/cargo/registry \
  -e CARGO_TARGET_DIR=/src/target/cross \
  "${extra[@]}" \
  hiday-rs-cross bash -c 'sub=$1; shift; cargo "$sub" --target '"$target"' "$@"; status=$?; chown -R '"$(id -u):$(id -g)"' target Cargo.lock; exit $status' _ "$@"
