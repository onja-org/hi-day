#!/usr/bin/env bash
# Idle, sleep, offline and SIGTERM scenarios against a local backend. See
# README.md for the env it needs; it also sets the org's idle threshold to
# 1 minute for the run (and removes it again at the end).
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
# The queue is read below as JSON, so it's kept unsealed (a dev-overrides
# build only). SEALED=1 runs it sealed, as it ships: "queued" then says
# which files hold it rather than what's in them.
if [ -n "${SEALED:-}" ]; then unset HIDAY_PLAIN_QUEUE; else export HIDAY_PLAIN_QUEUE=1; fi
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}
P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}; P2=${HIDAY_E2E_PROJECT_2:?set HIDAY_E2E_PROJECT_2}
: "${PGPASSWORD:?set PGPASSWORD}"
PROXY_PORT=3002
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt
IDLE=$OUT/idle-seconds; echo 0 > "$IDLE"
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
entries(){ q "select coalesce(p.name,'-')||'  '||to_char(te.\"startedAt\",'HH24:MI:SS.MS')||' → '||coalesce(to_char(te.\"endedAt\",'HH24:MI:SS.MS'),'running') from time_entries te left join projects p on p.id=te.\"projectId\" join memberships m on m.id=te.\"membershipId\" where m.\"userId\"='$USER_ID' and te.\"startedAt\" > now() - interval '30 minutes' order by te.\"startedAt\""; }
proxy_up(){ socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr TCP:localhost:3001 & echo $! > "$OUT/proxy.pid"; wait_s 0.3; }
# Children first: each holds one of the app's open keep-alive connections,
# and outlives (re-parented) a parent killed before them.
proxy_down(){ pkill -P "$(cat "$OUT/proxy.pid")" 2>/dev/null; kill "$(cat "$OUT/proxy.pid")" 2>/dev/null; wait_s 0.3; }
# Accepts connections and never answers: a hanging network.
blackhole_up(){ socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr SYSTEM:'sleep 60' 2>/dev/null & echo $! > "$OUT/proxy.pid"; wait_s 0.3; }
# ONLY="D E" runs just those scenarios (sign-in and sign-out always run).
want(){ [ -z "${ONLY:-}" ] || [[ " $ONLY " == *" $1 "* ]]; }
launch(){ launch_nowait; wait_s 2.5; }
launch_nowait(){
  env PATH="$D/bin:$PATH" DESKTOP_API_URL=http://localhost:$PROXY_PORT WAYLAND_DISPLAY= \
    HIDAY_FAKE_IDLE_FILE="$IDLE" HIDAY_IDLE_POLL_MS=1000 HIDAY_DEBUG_POWER=1 "$B" >> "$OUT/app.log" 2>&1 &
  pid=$!; echo "$pid" > "$OUT/app.pid"
}
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
# Scenario E ends with the app quit: later ones start it again if needed.
ensure_app(){ kill -0 "$pid" 2>/dev/null || launch; }
stop_app(){ kill -TERM "$pid" 2>/dev/null; while kill -0 "$pid" 2>/dev/null; do wait_s 0.05; done; }
shows(){ ui dump | grep -E "label: '(You were away|IDLE FOR|Offline|.*waiting|Timer stopped|Tracking resumed)|push button: '(Start timer|Stop timer|Keep it — I was working|Discard idle time & resume)'" | sed "s/^ */   ui: /"; }

q "update organisations set settings = coalesce(settings,'{}'::jsonb) || '{\"idleThresholdMinutes\":1}' where id='$ORG_ID'" >/dev/null
trap 'q "update organisations set settings = settings - '"'"'idleThresholdMinutes'"'"' where id='"'"'$ORG_ID'"'"'" >/dev/null; proxy_down; kill $pid 2>/dev/null; org_settings_restore' EXIT
: > "$OUT/app.log"; proxy_up; launch

step "Sign in"
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
curl -s -o /dev/null -w "   approve: HTTP %{http_code}\n" -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 4.5
echo "   logind delay locks: $(systemd-inhibit --list 2>/dev/null | grep -c 'Hi Day')"

if want A; then
step "A. Idle past the 1 min threshold → hold; input back → Discard"
ui click "$P1" >/dev/null; t0=$(date +%s.%N)
wait_s 64; echo 61 > "$IDLE"; wait_s 3
shows; entries | sed 's/^/   db: /'
echo "   expected cut ≈ start + 3s"
echo 2 > "$IDLE"; wait_s 2.5; tback=$(date +%s.%N)
ui click "Discard idle time & resume" >/dev/null; wait_s 2
shows; entries | tail -1 | sed 's/^/   db (new): /'
echo "   expected new start ≈ $(date -d @"$(echo "$tback - 2" | bc)" +%T)"

fi
if want B; then
step "B. Short sleep (< threshold) → the same entry carries on: no stop, no new entry"
echo 0 > "$IDLE"; wait_s 1.5
kill -USR1 "$pid"; wait_s 2; entries | tail -1 | sed 's/^/   db after sleep: /'
wait_s 5; kill -USR2 "$pid"; wait_s 3
shows; entries | tail -2 | sed 's/^/   db after wake: /'

fi
if want C; then
step "C. Long sleep (> threshold) → the entry ends where input stopped (named, reason sleep); asks; Keep restarts from there"
echo 0 > "$IDLE"; wait_s 1.5
kill -USR1 "$pid"; wait_s 62; kill -USR2 "$pid"; wait_s 3
shows
ui click "Keep it — I was working" >/dev/null; wait_s 2
shows; entries | tail -2 | sed 's/^/   db: /'

fi
if want D; then
step "D. Offline: stop; start other project; quit + relaunch offline; start/stop again; reconnect"
queued(){
  if [ -n "${SEALED:-}" ]; then (cd "$HOME/.config/hiday" && echo "files: $(ls -m pending-timer-ops* 2>/dev/null)"); return; fi
  python3 -c "import json;print([o['type'] for o in json.load(open('$HOME/.config/hiday/pending-timer-ops.json'))])" 2>/dev/null || echo "[]"
}
# Running already after C: a click on the running row would stop it.
ui dump | grep -q "push button: 'Stop timer'" || { ui click "$P1" >/dev/null; wait_s 3; }
proxy_down
ui click "Stop timer" >/dev/null; wait_s 1; t1=$(date +%T.%3N)
ui click "$P2" >/dev/null; wait_s 1; t2=$(date +%T.%3N)
shows; echo "   queued: $(queued)"
wait_s 3; echo "   quitting (SIGTERM pauses) and relaunching while offline…"; kill -TERM "$pid"
# Offline, the quit spends its 5 s drain on uploads that can't go: a launch
# before it exits would only show the old window.
while kill -0 "$pid" 2>/dev/null; do wait_s 0.1; done; t3=$(date +%T.%3N)
# ADOPT=1: what was queued plain (as by an older version) is relaunched
# sealed, which must bring it across rather than set it aside.
if [ -n "${ADOPT:-}" ]; then unset HIDAY_PLAIN_QUEUE; SEALED=1; fi
launch
shows; ui dump | grep -E "list item" | sed "s/^ */   ui (from cache): /"; echo "   queued: $(queued)"
ui click "$P1" >/dev/null; wait_s 1; t4=$(date +%T.%3N)
wait_s 3; ui click "Stop timer" >/dev/null; wait_s 1; t5=$(date +%T.%3N)
shows; echo "   queued: $(queued)"
echo "   clicked: stop ~$t1, start P2 ~$t2, quit ~<$t3, start P1 ~$t4, stop ~$t5"
proxy_up; echo "   reconnected; waiting for the 30s refresh…"; wait_s 32
shows; entries | tail -3 | sed 's/^/   db: /'; echo "   queued: $(queued)"

fi
if want E; then
step "E. SIGTERM while running → paused before exit"
ui click "$P1" >/dev/null; wait_s 3
kill -TERM "$pid"; wait_s 3
echo "   process alive: $(kill -0 "$pid" 2>/dev/null && echo yes || echo no)"; entries | tail -1 | sed 's/^/   db: /'

fi
if want B2; then
step "B′. Sleep while the network is down, back before wake → the entry carries on, nothing queued"
ensure_app
ui click "$P1" >/dev/null; wait_s 3; echo 0 > "$IDLE"; wait_s 1.5
proxy_down; kill -USR1 "$pid"; wait_s 2
echo "   queued while asleep: $(python3 -c "import json;print([o['type'] for o in json.load(open('$HOME/.config/hiday/pending-timer-ops.json'))])" 2>/dev/null || echo "[]")"
wait_s 3; proxy_up; kill -USR2 "$pid"; wait_s 4
shows; entries | tail -2 | sed 's/^/   db: /'
ui click "Stop timer" >/dev/null; wait_s 1
fi

if want F; then
step "F. Sleep while a startup refresh hangs → handled fast, at the signal time"
ensure_app
ui click "$P1" >/dev/null; wait_s 3
kill -KILL "$pid"; wait_s 0.5; proxy_down; blackhole_up
: > "$OUT/power.log"; launch_nowait; wait_s 0.9
sig_at=$(date +%s.%3N); kill -USR1 "$pid"; wait_s 3
echo "   signal sent at $sig_at"; grep " power " "$OUT/app.log" | tail -2 | sed 's/^/   log: /'
s=$(date +%s%N); kill -TERM "$pid"; while kill -0 "$pid" 2>/dev/null; do timeout 0.02 tail -f /dev/null; done
echo "   quit (refresh still hanging) took $(( ($(date +%s%N)-s)/1000000 )) ms"
proxy_down; proxy_up; launch; wait_s 3
shows; entries | tail -2 | sed 's/^/   db: /'
ui click "Stop timer" >/dev/null; wait_s 1
fi

if want G; then
step "G. Idle past the threshold, then 'Assign to another project…': the idle time is kept on that project"
echo 0 > "$IDLE"; ui click "Stop timer" >/dev/null 2>&1; wait_s 1
ui click "$P1" >/dev/null; wait_s 64; echo 61 > "$IDLE"; wait_s 3
echo 2 > "$IDLE"; wait_s 2
ui click "Assign to another project…" >/dev/null; wait_s 1; ui click "$P2" >/dev/null; wait_s 3
entries | tail -2 | sed 's/^/   db: /'
q "select '   idle seconds kept on the new entry: '||coalesce(\"idleSeconds\"::text,'none') from time_entries te join memberships m on m.id=te.\"membershipId\" where m.\"userId\"='$USER_ID' order by te.\"startedAt\" desc limit 1"
echo "   expected: $P2 starting where $P1 was cut, still running"
ui click "Stop timer" >/dev/null; wait_s 2

fi
step "Sign out"
stop_app; launch; ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 2
grep -vE "^\s*$" "$OUT/app.log" | grep -v "^[0-9]*\.[0-9]* (timer|idle)" | sed 's/^/   log: /' | head -10
