#!/usr/bin/env bash
# The completion plan's group 0 (docs/completion-plan.md), end to end:
#   A. Window titles off → no title in what's queued on disk (0.1).
#   B. Website capture after a cancelled sign-out picks up again (0.5).
#   C. Work stopped offline stays on today's total across a refresh and
#      a relaunch (0.4).
#   D. Settings cached from the last run apply at once after a relaunch:
#      a mobile-only block shows without a second stop, and the Wayland
#      screenshot banner comes back (0.3).
#   E. Quit with a website open: it uploads in the drain (0.5).
#   F. The server revokes the session: nothing of it is left on disk (0.2).
#   G. Sign out anyway, offline: captures and websites are deleted, the
#      queued timer change stays (decision 4.7).
# The URL reader is Electron's scripted mock, as in url-capture.sh. Prints
# counts and hosts only, never titles. Same env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
MOCK=${HIDAY_MOCK_RESOLVER:-$ROOT/../desktop/src/main/url-capture/tests/mock-resolver.mjs}
export HIDAY_PLAIN_QUEUE=1
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
PROXY_PORT=3002
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt
DATA=$HOME/.config/hiday
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
org(){ q "update organisations set settings = coalesce(settings,'{}'::jsonb) || '$1' where id='$ORG_ID'" >/dev/null; }
proxy_up(){ socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr TCP:localhost:3001 2>/dev/null & echo $! > "$OUT/proxy.pid"; wait_s 0.3; }
proxy_down(){ pkill -P "$(cat "$OUT/proxy.pid")" 2>/dev/null; kill "$(cat "$OUT/proxy.pid")" 2>/dev/null; wait_s 0.3; }
device(){ q "select id from devices where \"deviceFingerprint\"='$(cat "$DATA/device-fingerprint.txt")'"; }
sql(){ python3 -c "import sqlite3,sys;print(sqlite3.connect(sys.argv[1]).execute(sys.argv[2]).fetchone()[0])" "$@" 2>/dev/null || echo "?"; }
# App events queued on disk since id $1: how many, and how many carry a title.
events_since(){ sql "$DATA/offline-queue.db" "select count(*)||' queued, '||sum(payload like '%\"title\"%')||' with a title' from queued_items where kind='app-event' and id > $1"; }
last_event(){ sql "$DATA/offline-queue.db" "select coalesce(max(id),0) from queued_items where kind='app-event'"; }
today(){ ui dump | grep -oE "Today [0-9:]+" | head -1; }
url_local(){ sql "$DATA/url-sessions.sqlite" "select count(*)||' sessions, '||sum(synced_at is null)||' unsent, '||sum(ended_at is null)||' open' from url_sessions"; }
url_server(){ q "select count(*) from url_sessions where \"deviceId\"='$(device)'"; }
captures(){ sql "$DATA/offline-queue.db" "select count(*) from queued_items"; }
timer_changes(){ python3 -c "import json;print(len(json.load(open('$DATA/pending-timer-ops.json'))))" 2>/dev/null || echo 0; }
files(){ for f in offline-cache.json last-stop.json idle-hold.json; do printf '%s=%s ' "$f" "$(test -e "$DATA/$f" && echo kept || echo gone)"; done; echo; }
launch(){
  # Idle read from a file holding 0: nobody touches this desktop during the
  # run, and its real idle would stop every timer the moment it starts.
  echo 0 > "$OUT/group0-idle"
  env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:$PROXY_PORT HIDAY_QUEUE_FLUSH_MS=600000 HIDAY_FAKE_IDLE_FILE="$OUT/group0-idle" \
    HIDAY_DEBUG_SETTINGS=1 HIDAY_DEBUG_URL=1 HIDAY_URL_RESOLVER="node $MOCK $OUT/group0-fixture.json" "$B" >> "$OUT/group0.log" 2>&1 &
  pid=$!; wait_s 4
}
quit(){ kill -TERM $pid; while kill -0 $pid 2>/dev/null; do wait_s 0.05; done; }
sign_in(){
  rm -f "$HIDAY_E2E_OPENED"
  ui click "Log in" >/dev/null; wait_s 1.5
  local code jwt; code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
  jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
  curl -s -o /dev/null -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
  wait_s 4.5
}

# One page in front all the time, read on every ask.
rules=$(for _ in $(seq 200); do printf '{"op":"resolve","action":"respond","response":{"url":"example.com/a","title":"A","browser":"chrome","private":false,"source":"atspi","confidence":"displayed","ms":3}},'; done)
cat > "$OUT/group0-fixture.json" <<EOF
{ "ready": { "platform": "mock", "caps": ["focus", "url"] },
  "events": [ { "afterMs": 1500, "event": { "ev": "focus", "pid": 111, "hwnd": 222, "app": "google-chrome", "title": "A" } } ],
  "rules": [ ${rules%,} ] }
EOF

trap 'proxy_down; kill $pid 2>/dev/null; org_settings_restore' EXIT
: > "$OUT/group0.log"
mkdir -p "$DATA"; echo '{"autoStartTimer":false}' > "$DATA/setup-state.json"
org '{"appUrlTracking":"apps_urls","windowTrackingEnabled":true,"allowedApps":"all","screenshotsEnabled":false}'
proxy_up; launch
# A fresh HOME gets the browser launchers written, and with them the
# first-run "restart your browsers" screen. Its Continue would restart the
# browsers really running on this desktop: never pressed — a second launch
# writes nothing and doesn't show it.
if ui dump | grep -q "One quick step"; then quit; launch; fi
sign_in

step "A. Window titles: on, then off (0.1)"
ui click "$P1" >/dev/null; mark=$(last_event); wait_s 12
echo "   titles on:  $(events_since "$mark")"
org '{"windowTrackingEnabled":false}'; wait_s 17; mark=$(last_event); wait_s 12
echo "   titles off: $(events_since "$mark")"
org '{"windowTrackingEnabled":true}'

step "B. Website capture after a cancelled sign-out (0.5)"
echo "   before: $(url_local)"
proxy_down
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 4
echo "   warning shown: $(ui dump | grep -c 'Not everything has been sent')"
ui click "Stay signed in" >/dev/null; at=$(wc -l < "$OUT/group0.log"); wait_s 12
echo "   website readings since Stay signed in: $(tail -n +"$at" "$OUT/group0.log" | grep -cE '^url capture: (Opened|Extended)') (timer still running: $(ui dump | grep -c "push button: 'Stop timer'"))"
proxy_up; wait_s 2

step "C. Work stopped offline stays on today's total (0.4)"
wait_s 3; proxy_down; wait_s 2
ui click "Stop timer" >/dev/null; wait_s 2
echo "   just stopped (queued):       $(today)"
wait_s 35
echo "   after an offline refresh:    $(today)"
quit; launch
echo "   relaunched offline:          $(today)"
proxy_up; wait_s 35
echo "   back online, queue sent:     $(today)  (queued timer changes left: $(python3 -c "import json;print(len(json.load(open('$DATA/pending-timer-ops.json'))))" 2>/dev/null || echo 0))"

step "D. Settings cached from the last run apply at once (0.3)"
org '{"allowedApps":"mobile_only"}'; wait_s 17
echo "   blocked:   notice $(ui dump | grep -c 'Your organisation now tracks')"
stop_written=$(stat -c %Y "$DATA/last-stop.json" 2>/dev/null || echo none)
echo "   the block's stop recorded: $([ "$stop_written" = none ] && echo no || echo yes)"
quit; wait_s 1.5; launch
echo "   relaunch:  notice $(ui dump | grep -c 'Your organisation now tracks'); last stop rewritten: $([ "$(stat -c %Y "$DATA/last-stop.json" 2>/dev/null || echo none)" = "$stop_written" ] && echo no || echo yes)"
org '{"allowedApps":"all","screenshotsEnabled":true}'; wait_s 17
echo "   screenshots on, no grant: banner $(ui dump | grep -c 'Grant Access')"
quit; launch
echo "   relaunch:  banner $(ui dump | grep -c 'Grant Access')"
org '{"screenshotsEnabled":false}'; wait_s 17

step "E. Quit with a website open: it uploads in the drain (0.5)"
ui click "$P1" >/dev/null; wait_s 10
echo "   before quit: local $(url_local); server $(url_server)"
quit
echo "   after quit:  local $(url_local); server $(url_server)"

step "F. The server revokes the session (0.2)"
launch; ui click "$P1" >/dev/null; wait_s 3
echo "   signed in:   $(files)"
echo "   websites:    $(url_local); captures queued: $(captures)"
q "update device_sessions set \"revokedAt\"=now() where \"deviceId\"='$(device)' and \"revokedAt\" is null" >/dev/null
for _ in $(seq 40); do ui dump | grep -q "signed out — please log in" && break; wait_s 1; done
echo "   login shown: $(ui dump | grep -c "signed out — please log in")"
echo "   revoked:     $(files)"
echo "   websites:    $(url_local); captures queued: $(captures) (all deleted with the session)"

step "G. Sign out anyway, offline: captures go, the timer change stays (4.7)"
sign_in
# F's revocation left its entry running on the server: it's back at sign-in.
ui dump | grep -q "push button: 'Stop timer'" || ui click "$P1" >/dev/null
wait_s 12
proxy_down; ui click "Stop timer" >/dev/null; wait_s 2
echo "   offline:     websites $(url_local); captures queued: $(captures); timer changes: $(timer_changes)"
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 4
ui dump | grep -oE "[0-9]+ [a-z ]+ ha(s|ve)n't uploaded yet\. Signing out deletes [a-z]+ from this computer\." | sed 's/^/   warning: /'
ui click "Sign out anyway" >/dev/null; wait_s 4
echo "   signed out:  websites $(url_local); captures queued: $(captures); timer changes kept: $(timer_changes)"
proxy_up
quit
grep -E "panicked|could not" "$OUT/group0.log" | sort | uniq -c | head -5 | sed 's/^/   log: /'
exit 0
