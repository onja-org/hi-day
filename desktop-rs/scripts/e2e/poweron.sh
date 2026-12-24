#!/usr/bin/env bash
# Starting the timer when the computer comes on (main's auto-start.ts):
# once per power-on and day, through play's own path, with a card saying
# so; not again in the same power-on; not on a day a timer already ran; not
# when switched off. A new power-on is simulated by changing the remembered
# boot in setup-state.json (and, for "the next morning", the day a timer
# last ran). Same env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
STATE=$HOME/.config/hiday/setup-state.json
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
device(){ q "select id from devices where \"deviceFingerprint\"='$(cat "$HOME/.config/hiday/device-fingerprint.txt")'"; }
running(){ q "select count(*) from time_entries where \"deviceId\"='$(device)' and \"endedAt\" is null"; }
card(){ ui dump | grep -cE "Your timer has automatically started"; }
# Pretend the machine was switched off and on: the remembered boot is another one.
reboot(){ python3 -c "import json,sys;p=sys.argv[1];s=json.load(open(p));s['lastAutoStartedBoot']='id:an-earlier-boot';s.update(json.loads(sys.argv[2]));json.dump(s,open(p,'w'))" "$STATE" "${1:-{\}}"; }
# …overnight: no timer has run today yet either.
new_power_on(){ reboot "$(python3 -c "import json,sys;d=json.loads(sys.argv[1]);d['lastTimerRunDay']='2000-01-01';print(json.dumps(d))" "${1:-{\}}")"; }
launch(){
  env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 HIDAY_DEBUG_TIMER=1 "$B" >> "$OUT/poweron.log" 2>&1 &
  pid=$!; wait_s 4
}
relaunch(){ kill -TERM $pid; while kill -0 $pid 2>/dev/null; do wait_s 0.05; done; launch; }
trap 'kill $pid 2>/dev/null' EXIT
: > "$OUT/poweron.log"
# Off by default in the preview (it would double-track beside Electron):
# switched on, as the tray's Preferences does.
mkdir -p "$(dirname "$STATE")"; echo '{"autoStartTimer":true}' > "$STATE"
launch

step "A. Signing in on a fresh install is a first occasion: the timer starts, with a card"
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
curl -s -o /dev/null -w "   approve: HTTP %{http_code}\n" -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 6
echo "   running: $(running), card shown: $(card)"
python3 -c "import json;s=json.load(open('$STATE'));print('   remembered:', {k: s.get(k) for k in ('lastAutoStartedDay','lastAutoStartedBoot')})" | sed 's/id:[0-9a-f-]*/id:<this boot>/'

step "B. The card's Stop timer stops it"
ui click "Stop timer" >/dev/null; wait_s 3
echo "   running: $(running), card shown: $(card)"

step "C. Relaunching in the same power-on and day starts nothing"
relaunch; wait_s 2
echo "   running: $(running), card shown: $(card)"

step "C′. A reboot later the same day, after a timer ran, starts nothing"
reboot; relaunch; wait_s 2
echo "   running: $(running), card shown: $(card)"

step "D. A new power-on starts it again"
new_power_on; relaunch; wait_s 2
echo "   running: $(running), card shown: $(card)"
ui click "OK" >/dev/null; wait_s 1; echo "   after OK, card shown: $(card)"

step "E. Quitting pauses the timer, so the next power-on finds nothing running and starts again"
# (A power-on that finds a timer running — a sleep resumed without a quit —
# only spends the occasion: covered by power_on's unit tests.)
new_power_on; relaunch; wait_s 2
echo "   running: $(running), automatic starts so far: $(grep -c 'timer action: start.*(automatic)' "$OUT/poweron.log") (A, D, E)"
ui click "OK" >/dev/null; ui click "Stop timer" >/dev/null; wait_s 2

step "F. Switched off in Preferences: a new power-on starts nothing"
new_power_on '{"autoStartTimer": false}'; relaunch; wait_s 2
echo "   running: $(running), card shown: $(card)"

step "Sign out"
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 3
grep "timer action" "$OUT/poweron.log" | sed 's/^[0-9.]* /   log: /'
