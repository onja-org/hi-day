#!/usr/bin/env bash
# Screenshots end to end, without touching real storage or the real screen:
# - the backend must run with WASABI_* pointing at a local S3 (bucket
#   hiday-test; S3Mock in container `hiday-s3mock` — see README.md);
# - the app runs on an Xvfb display (:99), so what's captured is a synthetic
#   screen holding only the app's own window, and nothing pops up.
# Sets the org's screenshotsEnabled for the run; removes it again on exit.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
XDISPLAY=${HIDAY_E2E_DISPLAY:-:99}
PROXY_PORT=3002
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
proxy_up(){ socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr TCP:localhost:3001 2>/dev/null & echo $! > "$OUT/proxy.pid"; wait_s 0.3; }
proxy_down(){ pkill -P "$(cat "$OUT/proxy.pid")" 2>/dev/null; kill "$(cat "$OUT/proxy.pid")" 2>/dev/null; wait_s 0.3; }
device(){ q "select id from devices where \"deviceFingerprint\"='$(cat "$HOME/.config/hiday/device-fingerprint.txt")'"; }
shots(){ q "select count(*) from screenshots where \"deviceId\"='$(device)'"; }
queued(){ python3 -c "import sqlite3;print(sqlite3.connect('$HOME/.config/hiday/offline-queue.db').execute(\"select count(*) from queued_items where kind='screenshot'\").fetchone()[0])" 2>/dev/null || echo "?"; }
blobs(){ ls "$HOME/.config/hiday/offline-queue.db.blobs" 2>/dev/null | wc -l; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }

q "update organisations set settings = coalesce(settings,'{}'::jsonb) || '{\"screenshotsEnabled\":true}' where id='$ORG_ID'" >/dev/null
trap 'q "update organisations set settings = settings - '"'"'screenshotsEnabled'"'"' where id='"'"'$ORG_ID'"'"'" >/dev/null; proxy_down; kill $pid 2>/dev/null; org_settings_restore' EXIT
proxy_up
env PATH="$D/bin:$PATH" DISPLAY="$XDISPLAY" WAYLAND_DISPLAY= XDG_SESSION_TYPE=x11 DESKTOP_API_URL=http://localhost:$PROXY_PORT \
  HIDAY_SCREENSHOT_INTERVAL_MS=8000 HIDAY_DEBUG_SCREENSHOTS=1 HIDAY_QUEUE_FLUSH_MS=4000 "$B" > "$OUT/screenshots.log" 2>&1 &
pid=$!; wait_s 2.5

step "Sign in, start the timer → a screenshot at once, then every 8s"
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
curl -s -o /dev/null -w "   approve: HTTP %{http_code}\n" -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 17   # the settings poll picks up screenshotsEnabled within 15s
ui click "$P1" >/dev/null; wait_s 18
echo "   recorded in DB: $(shots); queued locally: $(queued)"
key=$(q "select \"storageKey\" from screenshots where \"deviceId\"='$(device)' order by \"capturedAt\" desc limit 1")
curl -s "${HIDAY_E2E_S3_URL:-http://127.0.0.1:9090/hiday-test}/$key" > "$OUT/latest-screenshot.jpg"
python3 -c "
import struct,sys
d=open('$OUT/latest-screenshot.jpg','rb').read()
i=2
while i<len(d) and d[i]==0xFF and d[i+1] not in (0xC0,0xC2): i+=2+struct.unpack('>H',d[i+2:i+4])[0]
h,w=struct.unpack('>HH',d[i+5:i+9]) if i<len(d) else (0,0)
print(f'   in storage: {len(d)} bytes, JPEG={d[:2]==bytes([0xFF,0xD8])}, {w}x{h}')"

step "Offline → screenshots wait on disk with their image bytes → reconnect uploads them"
proxy_down; before=$(shots); wait_s 18
echo "   while offline: DB $(shots) (was $before), queued $(queued), image files on disk $(blobs)"
proxy_up; wait_s 40
echo "   40s after reconnect: DB $(shots), queued $(queued), image files on disk $(blobs)"

step "Sign out with screenshots unsent → the warning counts them"
proxy_down; wait_s 10
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 4
ui dump | grep -oE "[0-9]+ screenshots?( and [0-9]+ activity records?)? ha(s|ve)n't uploaded yet[^.]*\." | sed 's/^/   ui: /'
ui click "Stay signed in" >/dev/null; proxy_up

step "Stop → no more screenshots"
ui click "Stop timer" >/dev/null; wait_s 2; a=$(grep -c "^screenshot at" "$OUT/screenshots.log"); wait_s 17
echo "   captures taken in the 17s after stopping: $(( $(grep -c "^screenshot at" "$OUT/screenshots.log") - a ))"

step "Sign out (online) → everything sent first"
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 6
echo "   signed in: $(ui dump | grep -qE "push button: 'Account menu'" && echo yes || echo no); DB $(shots); image files left on disk $(blobs)"
grep -E "screenshots:" "$OUT/screenshots.log" | sort | uniq -c | sed 's/^/   log: /' | head -5
