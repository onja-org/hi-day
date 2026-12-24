#!/usr/bin/env bash
# Builds the Rust agent for macOS — ON A MAC (Apple's SDK may only be used
# there), locally only; nothing is published:
#   target/dist/Hi Day (Rust preview).app     universal (Apple silicon + Intel), ad-hoc signed
#   target/dist/hiday-rs-mac-universal.zip    the app, zipped
#   target/dist/hiday-rs-mac-universal.dmg    the app, on a disk image
# Needs: Xcode command line tools (xcode-select --install) and rustup with
#   rustup target add aarch64-apple-darwin x86_64-apple-darwin
# Ad-hoc signed, like Electron's macOS build: macOS asks again for Screen
# Recording, Accessibility and Automation after every new build, and the
# first open needs right-click → Open (it isn't notarised).
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(uname -s)" = Darwin ] || { echo "Run this on a Mac (see the header)." >&2; exit 1; }
ROOT=$PWD
VERSION=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
NAME="Hi Day (Rust preview)"
DIST=$ROOT/target/dist; APP="$DIST/$NAME.app"; ICONS=$ROOT/../desktop/build/icons
export MACOSX_DEPLOYMENT_TARGET=12.0

for target in aarch64-apple-darwin x86_64-apple-darwin; do
  cargo build --release --target "$target"
done

rm -rf "$APP" && mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$DIST"
lipo -create -output "$APP/Contents/MacOS/hiday" \
  target/aarch64-apple-darwin/release/hiday target/x86_64-apple-darwin/release/hiday
sed "s/@VERSION@/$VERSION/g" packaging/macos/Info.plist > "$APP/Contents/Info.plist"

# The icon, from the PNGs the Electron build uses.
ICONSET=$(mktemp -d)/hiday.iconset; mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  cp "$ICONS/${size}x${size}.png" "$ICONSET/icon_${size}x${size}.png"
  double=$((size * 2))
  [ -f "$ICONS/${double}x${double}.png" ] && cp "$ICONS/${double}x${double}.png" "$ICONSET/icon_${size}x${size}@2x.png"
done
iconutil -c icns -o "$APP/Contents/Resources/hiday.icns" "$ICONSET"

codesign --force --options runtime --entitlements packaging/macos/entitlements.plist --sign - "$APP"
codesign --verify --strict "$APP"

rm -f "$DIST/hiday-rs-mac-universal.zip" "$DIST/hiday-rs-mac-universal.dmg"
ditto -c -k --keepParent "$APP" "$DIST/hiday-rs-mac-universal.zip"
hdiutil create -quiet -volname "$NAME" -srcfolder "$APP" -ov -format UDZO "$DIST/hiday-rs-mac-universal.dmg"
lipo -info "$APP/Contents/MacOS/hiday"
ls -l "$DIST"/hiday-rs-mac-universal.*
