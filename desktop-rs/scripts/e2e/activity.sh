#!/usr/bin/env bash
# Activity levels against a local backend: 200 ms segments make a 12 s
# period, and a fake idle file decides which segments saw input. Covers a
# busy and an idle period, the part-period on Stop, a period closed while
# offline, the part-period on quit (sent at the next launch) and on sleep,
# and Record activity switched off and on mid-entry (it splits there).
# Same env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
PROXY_PORT=3002
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
IDLE=$OUT/idle-seconds; echo 0 > "$IDLE"
QUEUE_DB=$HOME/.config/hiday/offline-queue.db
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
proxy_up(){ socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr TCP:localhost:3001 2>/dev/null & echo $! > "$OUT/proxy.pid"; wait_s 0.3; }
proxy_down(){ pkill -P "$(cat "$OUT/proxy.pid")" 2>/dev/null; kill "$(cat "$OUT/proxy.pid")" 2>/dev/null; wait_s 0.3; }
device(){ q "select id from devices where \"deviceFingerprint\"='$(cat "$HOME/.config/hiday/device-fingerprint.txt")'"; }
samples(){ q "select count(*) from activity_samples where \"deviceId\"='$(device)'"; }
queued(){ python3 -c "import sqlite3;print(sqlite3.connect('$QUEUE_DB').execute(\"select count(*) from queued_items where kind='activity-sample'\").fetchone()[0])" 2>/dev/null || echo "?"; }
# Each sample since $1 (an ISO time): percentage and length in seconds.
show(){ q "select '   '||\"activePercentage\"||'%  '||round(extract(epoch from \"periodEnd\"-\"periodStart\"),1)||'s  from '||to_char(\"periodStart\" at time zone 'utc','HH24:MI:SS.MS') from activity_samples where \"deviceId\"='$(device)' and \"periodEnd\" > '$1' order by \"periodStart\""; }
mark(){ q "select now()"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
launch(){
  env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:$PROXY_PORT HIDAY_FAKE_IDLE_FILE="$IDLE" \
    HIDAY_ACTIVITY_SEGMENT_MS=200 HIDAY_DEBUG_ACTIVITY=1 HIDAY_DEBUG_POWER=1 HIDAY_QUEUE_FLUSH_MS=3000 "$B" >> "$OUT/activity.log" 2>&1 &
  pid=$!; wait_s 2.5
}

ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
trap 'q "update organisations set settings = jsonb_set(settings, '"'"'{activityTrackingEnabled}'"'"', '"'"'true'"'"') where id='"'"'$ORG_ID'"'"'" >/dev/null; proxy_down; kill $pid 2>/dev/null; org_settings_restore' EXIT
: > "$OUT/activity.log"
proxy_up; launch

step "Sign in"
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
curl -s -o /dev/null -w "   approve: HTTP %{http_code}\n" -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 5

step "A. A busy period, then an idle one, then Stop mid-period (expect ~100%, ~0%, a short part-period)"
t=$(mark)
ui click "$P1" >/dev/null
wait_s 12.4; echo 5 > "$IDLE"; wait_s 12; echo 0 > "$IDLE"; wait_s 4
ui click "Stop timer" >/dev/null; wait_s 5
show "$t"

step "B. Offline: a period closes and waits in SQLite, then uploads on reconnect"
t=$(mark); before=$(samples)
ui click "Start timer" >/dev/null; wait_s 1; proxy_down; wait_s 13
echo "   while offline: DB $(samples) (was $before), queued locally $(queued)"
proxy_up; wait_s 36
echo "   36s after reconnect (failed batches back off 30s): DB $(samples), queued locally $(queued)"

step "C. Quit mid-period: the part-period is queued, sent at the next launch"
t=$(mark); wait_s 5
kill -TERM $pid; while kill -0 $pid 2>/dev/null; do wait_s 0.05; done
echo "   after quit: DB $(samples), queued locally $(queued)"
launch; wait_s 6
echo "   after relaunch: DB $(samples), queued locally $(queued)"
show "$t"

step "D. Sleep mid-period: the period ends where measuring stopped"
t=$(mark)
ui click "$P1" >/dev/null; wait_s 5
kill -USR1 $pid; wait_s 8; kill -USR2 $pid; wait_s 3
ui click "Stop timer" >/dev/null 2>&1; wait_s 5
show "$t"

step "E. Record activity switched off, then on, while the timer runs: the entry splits at each change, no samples while off"
# Through the admin API, as an admin's switch is: that's what records when it went off.
setting(){
  local public_id; public_id=$(q "select \"publicId\" from organisations where id='$ORG_ID'")
  curl -s -o /dev/null -w "   Record activity → $1: HTTP %{http_code}\n" -X PATCH -H "Cookie: access_token=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")" \
    -H "Content-Type: application/json" -d "{\"activityTrackingEnabled\":$1}" "localhost:3001/organisations/$public_id"
}
t=$(mark); t_utc=$(date -u +%Y-%m-%dT%H:%M:%S)
ui click "$P1" >/dev/null; wait_s 5
switch_utc=$(date -u +%Y-%m-%dT%H:%M:%S.%3N); setting false; wait_s 17; off_utc=$(date -u +%Y-%m-%dT%H:%M:%S); before=$(samples); wait_s 14
# Measured before the agent noticed: what began before the switch counts,
# what began after it (the agent hadn't heard yet) doesn't.
logged(){ grep -E "^activity [0-9]+% " "$OUT/activity.log" | awk -v a="$1" -v b="$2" '$3 >= a && $3 < b' | wc -l; }
stored(){ q "select count(*) from activity_samples where \"deviceId\"='$(device)' and \"periodStart\" >= '$1Z' and \"periodStart\" < '$2Z'"; }
echo "   began before the switch-off: $(logged "$t_utc" "$switch_utc") measured, $(stored "$t_utc" "$switch_utc") in DB (expect all)"
echo "   began after it, before the agent noticed: $(logged "$switch_utc" "$off_utc") measured, $(stored "$switch_utc" "$off_utc") in DB (expect 0)"
echo "   samples while off: $(( $(samples) - before )) (DB) — expect 0"
setting true; wait_s 17; wait_s 13
ui click "Stop timer" >/dev/null 2>&1; wait_s 5
show "$t"
q "select '   entry: '||to_char(\"startedAt\",'HH24:MI:SS')||' → '||coalesce(to_char(\"endedAt\",'HH24:MI:SS'),'running') from time_entries where \"deviceId\"='$(device)' and \"startedAt\" >= '$t' order by \"startedAt\""

step "Sign out"
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 3
echo "   queued locally after sign-out: $(queued)"
grep -E "^activity" "$OUT/activity.log" | wc -l | sed 's/^/   samples logged: /'
grep -E "activity: |panicked" "$OUT/activity.log" | sort | uniq -c | head -5 | sed 's/^/   log: /'
