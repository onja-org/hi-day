#!/usr/bin/env bash
# Quitting uploads what's waiting first (main's drainBeforeQuit): a dialog
# the moment Quit is pressed, "Remaining records: N" falling, at most 5 s,
# Close to leave at once; what's left goes up at the next launch.
# Work is queued with the proxy down: activity in 12 s periods
# (HIDAY_ACTIVITY_SEGMENT_MS=200) and offline timer changes.
#   A. online at quit: everything goes up before the app exits;
#   B. offline at quit: gives up after ~5 s, nothing lost (still queued);
#   C. Close: leaves at once;
#   D. nothing waiting: "Closing Hi Day" only, and quick.
# Same env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
# The queue is read below as JSON: keep it unsealed (a dev-overrides build only).
export HIDAY_PLAIN_QUEUE=1
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
PROXY_PORT=3002
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
QUEUE_DB=$HOME/.config/hiday/offline-queue.db; OPS=$HOME/.config/hiday/pending-timer-ops.json
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
proxy_up(){ socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr TCP:localhost:3001 2>/dev/null & echo $! > "$OUT/proxy.pid"; wait_s 0.3; }
proxy_down(){ pkill -P "$(cat "$OUT/proxy.pid")" 2>/dev/null; kill "$(cat "$OUT/proxy.pid")" 2>/dev/null; wait_s 0.3; }
queued(){ local a o; a=$(python3 -c "import sqlite3;print(sqlite3.connect('$QUEUE_DB').execute('select count(*) from queued_items').fetchone()[0])" 2>/dev/null || echo 0)
  o=$(python3 -c "import json;print(len(json.load(open('$OPS'))))" 2>/dev/null || echo 0); echo "$a queued, $o timer changes"; }
launch(){ env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:$PROXY_PORT HIDAY_ACTIVITY_SEGMENT_MS=200 HIDAY_QUEUE_FLUSH_MS=600000 "$B" >> "$OUT/drain.log" 2>&1 & pid=$!; wait_s 4; }
# Quits (SIGTERM), samples the dialog while it's up, reports how long it took.
quit_watching(){
  local t0 exited; t0=$(date +%s%N); rm -f "$OUT/exited"
  # Timed by a watcher of its own: the dump below can outlast the app (AT-SPI
  # calls to a window that has just gone wait out their timeouts).
  ( while kill -0 $pid 2>/dev/null; do sleep 0.02; done; date +%s%N > "$OUT/exited" ) &
  kill -TERM $pid; wait_s 0.3
  kill -0 $pid 2>/dev/null && timeout 3 python3 "$D/ui.py" "$pid" dump 2>/dev/null | grep -E "Uploading data|Closing Hi Day|Remaining records|Closing in|Saving your" | sed "s/^ */   dialog: /"
  [ "${1:-}" = close ] && { timeout 3 python3 "$D/ui.py" "$pid" click "Close" >/dev/null 2>&1; }
  while [ ! -s "$OUT/exited" ]; do wait_s 0.05; done
  echo "   quit took $(( ($(cat "$OUT/exited") - t0) / 1000000 )) ms; left on this computer: $(queued)"
}
work_offline(){ ui click "$P1" >/dev/null 2>&1; wait_s 1; proxy_down; ui click "Stop timer" >/dev/null; wait_s 1; ui click "Start timer" >/dev/null; wait_s 28; }
trap 'proxy_down; kill $pid 2>/dev/null' EXIT
mkdir -p "$HOME/.config/hiday"; echo '{"autoStartTimer":false}' > "$HOME/.config/hiday/setup-state.json"
: > "$OUT/drain.log"; proxy_up; launch
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
curl -s -o /dev/null -X POST -H "Cookie: access_token=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 5

step "A. Work queued offline, back online at quit: it all goes up before the app exits"
work_offline; echo "   before quit: $(queued)"; proxy_up; quit_watching

step "B. Still offline at quit: gives up after about 5 s, and keeps everything"
launch; work_offline; echo "   before quit: $(queued)"; quit_watching

step "C. Close leaves at once"
launch; wait_s 2; echo "   before quit: $(queued)"; quit_watching close

step "D. Nothing waiting: just 'Closing Hi Day', and quick"
proxy_up; launch; quit_watching >/dev/null  # sends what B and C left
launch; wait_s 2; echo "   before quit: $(queued)"; quit_watching
