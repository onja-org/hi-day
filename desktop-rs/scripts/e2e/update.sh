#!/usr/bin/env bash
# The updater against a local channel: a newer AppImage, signed with a
# throwaway key made for the run, is downloaded beside the running one and
# offered as "restart to apply"; Restart installs it and starts it. One
# whose signature doesn't match, and an old build relabelled as new, are
# refused. Builds the packages first. No backend needed, nothing published.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
OUT=${TMPDIR:-/tmp}/hiday-e2e/update; rm -rf "$OUT"; mkdir -p "$OUT/channel" "$OUT/install" "$OUT/config" "$OUT/keys"
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
# With the overrides on: the channel, key and first check below are those.
HIDAY_TEST_PACKAGE=1 "$ROOT/packaging/build-linux-packages.sh" >/dev/null 2>&1 || { echo "packaging failed"; exit 1; }
"$ROOT/docker/build-linux.sh" test -p hiday-core --no-run >/dev/null 2>&1
TESTS=$(ls -t "$ROOT"/target/focal/debug/deps/hiday_core-* | grep -v '\.d$' | head -1)
CURRENT=$ROOT/target/dist-test/hiday-rs-linux-x86_64.AppImage
# The "new" build: this one with a marker on the end (past the image, so it
# still runs), so it's plain to see which file ended up installed.
cp "$CURRENT" "$OUT/channel/new.AppImage"; printf 'HIDAY-UPDATE-MARKER' >> "$OUT/channel/new.AppImage"
sign(){ HIDAY_SIGN_FILE=$1 HIDAY_SIGN_VERSION=$2 HIDAY_SIGN_OUT=$OUT/keys "$TESTS" --ignored --exact updater::tests::sign_for_e2e >/dev/null; }
manifest(){ python3 -c "import json,sys;print(json.dumps({'version':'9.9.9','appimage':{'url':'http://127.0.0.1:8099/new.AppImage','signature':open(sys.argv[1]).read()}}))" "$OUT/keys/sig" > "$OUT/channel/latest-linux.json"; }
( cd "$OUT/channel" && exec python3 -m http.server 8099 --bind 127.0.0.1 ) >/dev/null 2>&1 & server=$!
trap 'kill $server $pid 2>/dev/null; pkill -f "$OUT/install/" 2>/dev/null' EXIT
run(){ # a fresh install of the current build, pointed at the local channel
  kill $pid 2>/dev/null; wait_s 1; cp "$CURRENT" "$OUT/install/hiday-rs.AppImage"; rm -f "$OUT/install/"*.update
  env XDG_CONFIG_HOME="$OUT/config" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 \
    HIDAY_UPDATE_CHANNEL=http://127.0.0.1:8099/latest-linux.json HIDAY_UPDATE_PUBLIC_KEY="$(cat "$OUT/keys/key")" \
    HIDAY_UPDATE_FIRST_CHECK_MS=1500 "$OUT/install/hiday-rs.AppImage" > "$OUT/app.log" 2>&1 &
  pid=$!; wait_s 8
}
banner(){ ui dump | grep -E "Version 9\.9\.9|push button: 'Restart now'" | sed "s/^ */   ui: /"; }
pid=

step "A. A signed newer build: downloaded, verified, offered"
sign "$OUT/channel/new.AppImage" 9.9.9; manifest; run
banner; echo "   waiting beside the app: $(ls "$OUT/install" | grep -c '\.update$')"

step "B. Restart installs it and starts the new copy"
ui click "Restart now" >/dev/null; wait_s 6
echo "   installed file is the new build: $(grep -c HIDAY-UPDATE-MARKER "$OUT/install/hiday-rs.AppImage")"
echo "   a new copy is running: $(pgrep -f "$OUT/install/hiday-rs.AppImage" | grep -vc "^$pid$")"
pkill -f "$OUT/install/hiday-rs.AppImage"; wait_s 1

step "C. A signature that doesn't match the file: refused"
sign "$CURRENT" 9.9.9; manifest; run
echo "   offered: $(banner | grep -c 'Version 9.9.9'); waiting: $(ls "$OUT/install" | grep -c '\.update$')"; grep -o "update 9.9.9: .*" "$OUT/app.log" | sed 's/^/   log: /'

step "D. An old build signed for its own version, relabelled 9.9.9: refused"
sign "$OUT/channel/new.AppImage" 0.0.5; manifest; run
echo "   offered: $(banner | grep -c 'Version 9.9.9'); waiting: $(ls "$OUT/install" | grep -c '\.update$')"; grep -o "update 9.9.9: .*" "$OUT/app.log" | sed 's/^/   log: /'
