#!/usr/bin/env bash
# A work-time limit reached while the timer runs (the server stops it and
# reports limitReached): the "Your timer has stopped" card and a
# notification, said once. The "not tracking" reminder that follows leads
# with why ("…when you reached your daily work-time limit"), as Electron's
# does, and offers no "keep that time". The organisation's daily limit
# is set 45 s above what's tracked today, and restored on exit. Same env as
# e2e.sh; see README.md.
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
ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
MEMBERSHIP=$(q "select id from memberships where \"userId\"='$USER_ID' and \"organisationId\"='$ORG_ID'")
# Today in UTC (the QA organisation's zone), every entry of this member.
tracked=$(q "select coalesce(round(sum(extract(epoch from coalesce(\"endedAt\", now()) - \"startedAt\"))), 0) from time_entries where \"membershipId\"='$MEMBERSHIP' and \"startedAt\" >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'")
limit=$(python3 -c "print(round(($tracked + 45) / 3600, 4))")
q "update organisations set settings = coalesce(settings,'{}'::jsonb) || jsonb_build_object('dailyLimitHours', $limit, 'reminderIntervalMinutes', 1) where id='$ORG_ID'" >/dev/null
trap 'q "update organisations set settings = settings - '"'"'dailyLimitHours'"'"' - '"'"'reminderIntervalMinutes'"'"' where id='"'"'$ORG_ID'"'"'" >/dev/null; kill $pid $mon 2>/dev/null; org_settings_restore' EXIT
mkdir -p "$HOME/.config/hiday"; echo '{"autoStartTimer":false}' > "$HOME/.config/hiday/setup-state.json"
env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 HIDAY_DEBUG_TIMER=1 "$B" > "$OUT/limit.log" 2>&1 & pid=$!; wait_s 3
dbus-monitor --session "interface='org.freedesktop.Notifications',member='Notify'" > "$OUT/notify.log" 2>&1 & mon=$!

step "Start with 45 s left of today's limit (${tracked}s tracked, limit ${limit} h)"
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
curl -s -o /dev/null -X POST -H "Cookie: access_token=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 5; ui click "$P1" >/dev/null; wait_s 80

step "The server stops it at the limit: said once, with a notification"
ui dump | grep -E "Your timer has stopped|your organisation allows today|push button: '(Start timer|Stop timer)'" | sed "s/^ */   ui: /"
echo "   'Time tracking stopped' notifications: $(grep -c 'Time tracking stopped' "$OUT/notify.log") (dbus-monitor shows each twice)"
ui click "Dismiss" >/dev/null; wait_s 40
echo "   said again after Dismiss: $(ui dump | grep -c 'Your timer has stopped')"

step "The reminder after it says why (interval 1 min, counted from the stop)"
wait_s 30
echo "   reminder card: $(ui dump | grep -c "You.re not tracking time"); says the limit: $(ui dump | grep -c "when you reached your daily work-time limit"); offers keep (want 0): $(ui dump | grep -c "keep that time")"
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 3
