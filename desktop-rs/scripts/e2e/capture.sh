#!/usr/bin/env bash
# App capture against a local backend: heartbeat health, window samples
# uploaded as app events, the SQLite queue across an outage, sampling
# stopping with the timer, and allowedApps=mobile_only. Prints app names
# only, never window titles. Same env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
PROXY_PORT=3002
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
QUEUE_DB=$HOME/.config/hiday/offline-queue.db
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
proxy_up(){ socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr TCP:localhost:3001 2>/dev/null & echo $! > "$OUT/proxy.pid"; wait_s 0.3; }
proxy_down(){ pkill -P "$(cat "$OUT/proxy.pid")" 2>/dev/null; kill "$(cat "$OUT/proxy.pid")" 2>/dev/null; wait_s 0.3; }
device(){ q "select id from devices where \"deviceFingerprint\"='$(cat "$HOME/.config/hiday/device-fingerprint.txt")'"; }
events(){ q "select count(*) from app_events where \"deviceId\"='$(device)'"; }
queued(){ python3 -c "import sqlite3;print(sqlite3.connect('$QUEUE_DB').execute(\"select count(*) from queued_items where kind='app-event'\").fetchone()[0])" 2>/dev/null || echo "?"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }

trap 'q "update organisations set settings = settings || '"'"'{\"allowedApps\":\"all\"}'"'"' where id='"'"'$ORG_ID'"'"'" >/dev/null; proxy_down; kill $pid 2>/dev/null; org_settings_restore' EXIT
proxy_up
# Our window renders through X11 so the AT-SPI driver sees it even when
# it opens behind another one; capture still knows the session is Wayland.
env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:$PROXY_PORT HIDAY_DEBUG_FOCUS=1 HIDAY_DEBUG_HEARTBEAT=1 HIDAY_DEBUG_SETTINGS=1 \
  HIDAY_QUEUE_FLUSH_MS=4000 "$B" > "$OUT/capture.log" 2>&1 &
pid=$!; wait_s 2.5

step "Sign in → heartbeat"
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
curl -s -o /dev/null -w "   approve: HTTP %{http_code}\n" -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 8
q "select '   device: capture='||coalesce(\"appCaptureStatus\"::text,'-')||' session='||coalesce(\"displaySession\",'-')||' seen '||extract(epoch from now()-\"lastSeenAt\")::int||'s ago' from devices where id='$(device)'"
grep -m1 "^heartbeat" "$OUT/capture.log" | sed 's/^/   log: /'

step "Timer running → window samples become app events"
ui click "$P1" >/dev/null; wait_s 16
echo "   app events in DB: $(events); queued locally: $(queued)"
q "select '   '||\"appName\"||'  ×'||count(*)||'  titled: '||count(title)||'  unavailable: '||coalesce(max(\"titleUnavailableReason\"::text),'-') from app_events where \"deviceId\"='$(device)' group by \"appName\""
grep -c "^sample:" "$OUT/capture.log" | sed 's/^/   samples taken: /'

step "Offline → samples wait in SQLite → reconnect uploads them"
proxy_down; before=$(events); wait_s 12
echo "   while offline: DB $(events) (was $before), queued locally $(queued)"
proxy_up; wait_s 36
echo "   36s after reconnect (failed batches back off 30s): DB $(events), queued locally $(queued)"

step "Stop → sampling stops"
ui click "Stop timer" >/dev/null; wait_s 12
q "select '   samples taken after the entry ended: '||count(*) from app_events a where a.\"deviceId\"='$(device)' and a.\"sampledAt\" > (select max(\"endedAt\") from time_entries where \"deviceId\"='$(device)')"

step "allowedApps = mobile_only → notice, Start refused"
q "update organisations set settings = settings || '{\"allowedApps\":\"mobile_only\"}' where id='$ORG_ID'" >/dev/null; wait_s 17
# (The notice has "can't" in it, so the dump prints it in double quotes.)
ui dump | grep -E "Your organisation now tracks" | sed "s/^ */   ui: /"
ui click "Start timer" >/dev/null; wait_s 1.5
q "select '   running entries: '||count(*) from time_entries te join memberships m on m.id=te.\"membershipId\" where m.\"userId\"='$USER_ID' and te.\"endedAt\" is null"
q "update organisations set settings = settings || '{\"allowedApps\":\"all\"}' where id='$ORG_ID'" >/dev/null; wait_s 17
echo "   after restoring 'all', notice shown: $(ui dump | grep -c "Your organisation now tracks")"

step "Sign out → what's queued uploads before the session is revoked"
before=$(events); echo "   before sign-out: DB $before, queued locally $(queued)"
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 3
echo "   after sign-out: DB $(events), queued locally $(queued)"
grep -E "atspi (activate|initially)|unavailable|failed|capture settings: Err" "$OUT/capture.log" | sed -E "s/ — .*//" | sort | uniq -c | sed 's/^/   log: /' | head -8
