#!/usr/bin/env bash
# Builds the Rust agent's Linux packages, locally only: an AppImage and a
# .deb, both named hiday-rs so they install beside the Electron app while
# it is still the one in use. Nothing is published.
#   packaging/build-linux-packages.sh      → target/dist/
# HIDAY_TEST_PACKAGE=1 builds them with the developer overrides on, into
# target/dist-test/, for scripts/e2e/update.sh only: never hand one out.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
VERSION=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
if [ "${HIDAY_TEST_PACKAGE:-}" = 1 ]; then DIST_NAME=dist-test; else DIST_NAME=dist; fi
DIST=$ROOT/target/$DIST_NAME; STAGE=$ROOT/target/packaging; TOOLS=$ROOT/target/packaging-tools
ICONS=$ROOT/../desktop/build/icons
# Pinned by checksum: both are "continuous" builds upstream, so a change
# there fails this build rather than slipping into a package.
APPIMAGETOOL_SHA256=e8c1169c4af66c3184d7ee110713d4be04befe671fa358e2c1591ee840553b03
RUNTIME_SHA256=617aa77314d57c8b8e4fae9c3f0b35af7b30d5529cb69e98f64f92510ed98a46

if [ "${HIDAY_TEST_PACKAGE:-}" = 1 ]; then
  echo "TEST PACKAGES: built with the developer overrides on. Not for anyone's machine." >&2
  docker/build-linux.sh build --release --features dev-overrides
else
  docker/build-linux.sh build --release
fi
rm -rf "$STAGE" && mkdir -p "$STAGE" "$DIST" "$TOOLS"
BIN=$ROOT/target/focal/release/hiday

desktop_entry() { # $1: Exec
  cat <<ENTRY
[Desktop Entry]
Type=Application
Name=Hi Day (Rust preview)
Comment=Hi Day time tracking — the Rust agent, for testing beside the current app
Exec=$1
Icon=hiday-rs
Terminal=false
Categories=Office;
StartupWMClass=hiday-rs
ENTRY
}

# The libraries winit opens at run time (xkbcommon, the X11 cursor and input
# ones, Wayland) are in Depends by hand: nothing links them, so nothing else
# says they're needed.
# --- .deb: /opt/hiday-rs, a menu entry, the icons ----------------------------
DEB=$STAGE/deb
install -Dm755 "$BIN" "$DEB/opt/hiday-rs/hiday"
desktop_entry /opt/hiday-rs/hiday > "$STAGE/hiday-rs.desktop"
install -Dm644 "$STAGE/hiday-rs.desktop" "$DEB/usr/share/applications/hiday-rs.desktop"
for png in "$ICONS"/*.png; do
  size=$(basename "$png" .png)
  install -Dm644 "$png" "$DEB/usr/share/icons/hicolor/$size/apps/hiday-rs.png"
done
# A command, under the preview's own name: `hiday` is Electron's.
mkdir -p "$DEB/usr/bin" && ln -s /opt/hiday-rs/hiday "$DEB/usr/bin/hiday-rs"
mkdir -p "$DEB/DEBIAN"
install -m755 packaging/linux/postrm "$DEB/DEBIAN/postrm"
cat > "$DEB/DEBIAN/control" <<CONTROL
Package: hiday-rs
Version: $VERSION
Architecture: amd64
Maintainer: Onja <https://github.com/onja-org>
Section: utils
Priority: optional
Depends: libc6 (>= 2.30), libfontconfig1, at-spi2-core, libx11-6, libx11-xcb1, libxcb1, libxcursor1, libxi6, libxkbcommon0, libxkbcommon-x11-0, libwayland-client0
Recommends: gstreamer1.0-tools, gstreamer1.0-pipewire
Description: Hi Day time tracking agent (Rust preview)
 The Rust rewrite of the Hi Day desktop agent, installed beside the
 current one for testing. Website tracking needs at-spi2-core; silent
 Wayland screenshots need GStreamer's PipeWire plugin.
CONTROL

# --- AppImage: AppRun is the binary itself -------------------------------------
APPDIR=$STAGE/AppDir
install -Dm755 "$BIN" "$APPDIR/usr/bin/hiday"
ln -s usr/bin/hiday "$APPDIR/AppRun"
desktop_entry hiday > "$APPDIR/hiday-rs.desktop"
install -Dm644 "$ICONS/256x256.png" "$APPDIR/hiday-rs.png"
for png in "$ICONS"/*.png; do
  size=$(basename "$png" .png)
  install -Dm644 "$png" "$APPDIR/usr/share/icons/hicolor/$size/apps/hiday-rs.png"
done

fetch() { # $1 file, $2 url, $3 sha256
  [ -f "$TOOLS/$1" ] || curl -sSfL -o "$TOOLS/$1" "$2"
  echo "$3  $TOOLS/$1" | sha256sum -c --quiet - || { echo "$1 changed upstream: check it and update the pin" >&2; exit 1; }
}
fetch appimagetool https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage $APPIMAGETOOL_SHA256
fetch runtime-x86_64 https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-x86_64 $RUNTIME_SHA256
chmod +x "$TOOLS/appimagetool"

# Both tools run in the 20.04 container: no FUSE there, so appimagetool unpacks itself.
docker run --rm -v "$ROOT":/src -w /src hiday-rs-focal bash -c "
  set -e
  dpkg-deb --root-owner-group --build target/packaging/deb target/$DIST_NAME/hiday-rs_${VERSION}_amd64.deb >/dev/null
  ARCH=x86_64 target/packaging-tools/appimagetool --appimage-extract-and-run --no-appstream \
    --runtime-file target/packaging-tools/runtime-x86_64 target/packaging/AppDir target/$DIST_NAME/hiday-rs-linux-x86_64.AppImage >/dev/null 2>&1
  chown -R $(id -u):$(id -g) target/$DIST_NAME target/packaging
"
ls -la "$DIST"
