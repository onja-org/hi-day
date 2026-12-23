#!/usr/bin/env bash
# The tray menu (main's tray-menu.ts), read and clicked over D-Bus as a
# panel does: Start/Stop following the timer, recent projects that start
# or switch, who is signed in, the web app's pages, Preferences. Needs a
# StatusNotifier host (GNOME with the AppIndicator extension). Same env as
# e2e.sh plus HIDAY_E2E_PROJECT_2; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}
P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}; P2=${HIDAY_E2E_PROJECT_2:?set HIDAY_E2E_PROJECT_2}
: "${PGPASSWORD:?set PGPASSWORD}"
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
tray(){ python3 "$D/traymenu.py" "$pid" "$@"; }
device(){ q "select id from devices where \"deviceFingerprint\"='$(cat "$HOME/.config/hiday/device-fingerprint.txt")'"; }
running(){ q "select coalesce((select p.name from time_entries te join projects p on p.id=te.\"projectId\" where te.\"deviceId\"='$(device)' and te.\"endedAt\" is null), 'nothing')"; }
mkdir -p "$HOME/.config/hiday"; echo '{"autoStartTimer":false}' > "$HOME/.config/hiday/setup-state.json"
env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 "$B" > "$OUT/tray.log" 2>&1 & pid=$!; wait_s 3
trap 'kill $pid 2>/dev/null' EXIT

step "Signed out"
tray dump | sed 's/^/   /'

step "Signed in, two projects tracked: recent projects, most recent first"
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
curl -s -o /dev/null -X POST -H "Cookie: access_token=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 5; ui click "$P1" >/dev/null; wait_s 2; ui click "$P2" >/dev/null; wait_s 2; ui click "Stop timer" >/dev/null; wait_s 20
tray dump | sed 's/^/   /'

step "A recent project starts it; the first item now reads Stop timer"
tray click "$P1" >/dev/null; wait_s 3
echo "   running: $(running)"; tray dump | head -1 | sed 's/^/   first item: /'
step "Another switches to it"
tray click "$P2" >/dev/null; wait_s 3; echo "   running: $(running)"
step "Stop timer stops it"
tray click "Stop timer" >/dev/null; wait_s 3; echo "   running: $(running)"

step "The web app's pages open in the browser"
rm -f "$HIDAY_E2E_OPENED"
for page in "Open dashboard" "Add/Edit time" "Add time note…"; do tray click "$page" >/dev/null; wait_s 1.5; done
sed 's/^/   opened: /' "$HIDAY_E2E_OPENED"

step "Preferences toggles power-on auto-start"
tray click "Start timer when the computer starts" >/dev/null; wait_s 1
python3 -c "import json;print('   autoStartTimer:', json.load(open('$HOME/.config/hiday/setup-state.json')).get('autoStartTimer'))"

step "Sign out… shows the window and signs out"
tray click "Sign out…" >/dev/null; wait_s 4; echo "   signed in: $(ui dump | grep -q "push button: 'Account menu'" && echo yes || echo no)"
