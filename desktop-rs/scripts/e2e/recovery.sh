#!/usr/bin/env bash
# A timer left running by a crash (main's recovered-timer.ts), simulated
# with SIGKILL, against a local backend. The thresholds are shortened:
# ask after 5 s of silence, end after 40 s.
#   A. a short gap carries on, no question;
#   B. a middling one asks; "No, stop it there" ends it where the app was
#      last alive;
#   C. "Yes, keep tracking" carries the same entry on;
#   D. a long one is ended at the last sign of life without asking;
#   E. an ordinary quit leaves nothing to ask about.
# Same env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
device(){ q "select id from devices where \"deviceFingerprint\"='$(cat "$HOME/.config/hiday/device-fingerprint.txt")'"; }
latest(){ q "select to_char(\"startedAt\",'HH24:MI:SS')||' → '||coalesce(to_char(\"endedAt\",'HH24:MI:SS'),'running') from time_entries where \"deviceId\"='$(device)' order by \"startedAt\" desc limit 1"; }
asked(){ ui dump | grep -c "Hi Day stopped unexpectedly"; }
launch(){
  env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 HIDAY_DEBUG_TIMER=1 \
    HIDAY_CRASH_RECOVERY_FLOOR_MS=5000 HIDAY_CRASH_RECOVERY_WINDOW_MS=40000 "$B" >> "$OUT/recovery.log" 2>&1 &
  pid=$!; wait_s 5
}
crash(){ kill -KILL $pid; wait $pid 2>/dev/null; date +%T; }
trap 'kill $pid 2>/dev/null' EXIT
mkdir -p "$HOME/.config/hiday"; echo '{"autoStartTimer":false}' > "$HOME/.config/hiday/setup-state.json"
: > "$OUT/recovery.log"; launch
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
curl -s -o /dev/null -X POST -H "Cookie: access_token=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 5

step "A. Killed and back within 5 s: carries on, no question"
ui click "$P1" >/dev/null; wait_s 3; crash >/dev/null; launch
echo "   asked: $(asked); entry: $(latest)"

step "B. Back after ~12 s: asked; 'No, stop it there' ends it where the app was last alive"
wait_s 2; killed=$(crash); wait_s 10; launch
echo "   killed at $killed; asked: $(asked)"
ui click "No, stop it there" >/dev/null; wait_s 3
echo "   entry: $(latest) (ends at the last sign of life, not now: $(date +%T))"

step "C. Asked again on another crash; 'Yes, keep tracking' carries the same entry on"
ui click "Start timer" >/dev/null; wait_s 3; before=$(latest); crash >/dev/null; wait_s 10; launch
echo "   asked: $(asked)"; ui click "Yes, keep tracking" >/dev/null; wait_s 3
echo "   before: $before; after: $(latest)"

step "D. Back after more than 40 s: ended at the last sign of life without asking"
killed=$(crash); wait_s 45; launch
echo "   killed at $killed; asked: $(asked); entry: $(latest)"
# Said, and still said once the status has been read again.
wait_s 6; echo "   said: $(ui dump | grep -c "when Hi Day closed unexpectedly")"
ui click "Dismiss" >/dev/null; echo "   after Dismiss: $(ui dump | grep -c "when Hi Day closed unexpectedly")"

step "E. An ordinary quit (SIGTERM pauses) leaves nothing to ask about"
ui click "Start timer" >/dev/null; wait_s 3; kill -TERM $pid; while kill -0 $pid 2>/dev/null; do wait_s 0.05; done; wait_s 10; launch
echo "   asked: $(asked); entry: $(latest)"
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 3
grep "recovered timer" "$OUT/recovery.log" | sed 's/^[0-9.]* /   log: /'
