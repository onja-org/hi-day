#!/usr/bin/env bash
# Signs a built AppImage with the team's minisign key and writes the
# channel's manifest beside it, for whoever holds that key — the updater
# installs nothing else. Not run in CI; nothing here publishes anything.
#
# One-time, by the key's holder (keep minisign.key private and safe):
#   minisign -G -p minisign.pub -s minisign.key
#   then put the base64 line of minisign.pub in core/src/updater.rs PUBLIC_KEY.
#
#   packaging/sign-release.sh <minisign.key> <base URL the files will be served from>
#     → target/dist/hiday-rs-linux-x86_64.AppImage.minisig and latest-linux.json
set -euo pipefail
KEY=${1:?minisign secret key}; BASE=${2:?base URL, e.g. https://example.org/hiday-rs/0.0.2}
cd "$(dirname "$0")/.."
VERSION=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
DIST=target/dist; APPIMAGE=$DIST/hiday-rs-linux-x86_64.AppImage; DEB=$DIST/hiday-rs_${VERSION}_amd64.deb
command -v minisign >/dev/null || { echo "minisign is not installed (apt install minisign)" >&2; exit 1; }
[ -f "$APPIMAGE" ] || { echo "build first: packaging/build-linux-packages.sh" >&2; exit 1; }
# The trusted comment is part of what's signed: the updater refuses a build
# whose comment doesn't name the version it's offered as.
minisign -S -s "$KEY" -m "$APPIMAGE" -t "hiday-rs $VERSION linux-x86_64"
python3 - "$VERSION" "$BASE" "$APPIMAGE.minisig" "$(basename "$DEB")" > "$DIST/latest-linux.json" <<'PY'
import json, sys
version, base, sig, deb = sys.argv[1:]
base = base.rstrip("/")
print(json.dumps({
    "version": version,
    "appimage": {"url": f"{base}/hiday-rs-linux-x86_64.AppImage", "signature": open(sig).read()},
    "deb": {"url": f"{base}/{deb}"},
    "releaseNotesUrl": base,
}, indent=2))
PY
echo "signed $VERSION: $APPIMAGE.minisig, $DIST/latest-linux.json"
