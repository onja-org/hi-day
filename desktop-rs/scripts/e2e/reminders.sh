#!/usr/bin/env bash
# "You.re not tracking time" reminders (main's tracking-reminder.ts) and
# the backlog warning (sync-backlog.ts), against a local backend:
#   A. the alert after the organisation's interval, with Start timer;
#   B. the backlog banner after an outage, once the timer has stopped
#      (threshold shortened to 20 s), never a notification,
#      gone once everything is sent;
#   C. a notification when delivery is "notification";
#   D. signed out, the last settings heard still remind, with a log-in line.
# The interval is set to 1 minute straight in the database (the admin API
# holds it at 5 or more). About 6 minutes. Same env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
PROXY_PORT=3002
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
proxy_up(){ socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr TCP:localhost:3001 2>/dev/null & echo $! > "$OUT/proxy.pid"; wait_s 0.3; }
proxy_down(){ pkill -P "$(cat "$OUT/proxy.pid")" 2>/dev/null; kill "$(cat "$OUT/proxy.pid")" 2>/dev/null; wait_s 0.3; }
ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
org(){ q "update organisations set settings = coalesce(settings,'{}'::jsonb) || '$1'::jsonb where id='$ORG_ID'" >/dev/null; }
card(){ ui dump | grep -E "label: \"You.re not tracking time\"|You have not tracked|remaining in your work day|log in to start|push button: '(Start timer|Not now)'" | sed "s/^ */   ui: /"; }
backlog(){ ui dump | grep -c "waiting to upload"; }
sign_in(){
  rm -f "$HIDAY_E2E_OPENED"; ui click "Log in" >/dev/null; wait_s 1.5
  local code; code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
  curl -s -o /dev/null -X POST -H "Cookie: access_token=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
  wait_s 5
}
trap 'q "update organisations set settings = settings - '"'"'reminderIntervalMinutes'"'"' - '"'"'reminderDelivery'"'"' where id='"'"'$ORG_ID'"'"'" >/dev/null; proxy_down; kill $mon $pid 2>/dev/null; org_settings_restore' EXIT

org '{"reminderIntervalMinutes": 1, "reminderDelivery": "alert"}'
mkdir -p "$HOME/.config/hiday"; echo '{"autoStartTimer":false}' > "$HOME/.config/hiday/setup-state.json"
proxy_up
env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:$PROXY_PORT HIDAY_BACKLOG_WARNING_MS=20000 "$B" > "$OUT/reminders.log" 2>&1 &
pid=$!; wait_s 3
dbus-monitor --session "interface='org.freedesktop.Notifications',member='Notify'" > "$OUT/notify.log" 2>&1 & mon=$!

step "A. A minute untracked: the alert, and its Start timer starts the timer"
sign_in; wait_s 95; card
ui click "Start timer" >/dev/null; wait_s 3
echo "   card gone: $([ "$(card | wc -l)" = 0 ] && echo yes || echo no); timer running: $(ui dump | grep -q "push button: 'Stop timer'" && echo yes || echo no)"

step "B. Offline with a queued stop: the backlog banner (in the window only) 20 s after the stop, gone once sent"
proxy_down; ui click "Stop timer" >/dev/null; wait_s 55
echo "   banner shown: $(backlog); notifications (want 0): $(grep -c "waiting to upload" "$OUT/notify.log")"
proxy_up; wait_s 40
echo "   after reconnecting, banner shown: $(backlog)"
ui click "Not now" >/dev/null 2>&1  # a reminder may have come up meanwhile

step "C. Delivery by notification"
org '{"reminderDelivery": "notification"}'; : > "$OUT/notify.log"; wait_s 95
# The app's own Notify calls (the shell relays each onwards; emptying the
# log under dbus-monitor leaves NULs ahead of them), and the
# alert by its Not now (the window's own Start timer is always there).
sent=$(awk '/^method call/ { ours = /destination=org.freedesktop.Notifications/ } ours && /string "Not tracking time"/ { n++ } END { print n + 0 }' <(tr -d '\000' < "$OUT/notify.log"))
echo "   'Not tracking time' notifications: $sent; alert shown: $(ui dump | grep -c "push button: 'Not now'")"

step "D. Signed out, the last settings heard still remind"
org '{"reminderDelivery": "alert"}'; wait_s 20
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 80; card
ui click "Not now" >/dev/null; wait_s 1; echo "   after Not now, card lines: $(card | wc -l)"
