#!/usr/bin/env bash
# The day's totals and the project clicks, against a local backend: a row
# starts its project, the clock is the project's day (so stopping and
# starting again carries on), play resumes the last project (across a
# relaunch too), another row switches in one step, the running row stops,
# and an entry from before the organisation's day began is split. Same env
# as e2e.sh plus HIDAY_E2E_PROJECT_2; see README.md.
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
device(){ q "select id from devices where \"deviceFingerprint\"='$(cat "$HOME/.config/hiday/device-fingerprint.txt")'"; }
# The clock area and the rows, as the window shows them.
shows(){ ui dump | grep -E "label: '([0-9]{2}:){2}[0-9]{2}'|label: 'Today|label: '($P1|$P2|Tracking time)'|push button: '(Start timer|Stop timer)'" | sed "s/^ */   ui: /"; }
entries(){ q "select '   db: '||p.name||'  '||to_char(te.\"startedAt\",'HH24:MI:SS.MS')||' → '||coalesce(to_char(te.\"endedAt\",'HH24:MI:SS.MS'),'running') from time_entries te join projects p on p.id=te.\"projectId\" where te.\"deviceId\"='$(device)' order by te.\"startedAt\", te.\"endedAt\" nulls last"; }
ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
ZONE_BEFORE=$(q "select coalesce(settings->>'timezone','') from organisations where id='$ORG_ID'")
restore_zone(){
  if [ -n "$ZONE_BEFORE" ]; then q "update organisations set settings = jsonb_set(settings, '{timezone}', to_jsonb('$ZONE_BEFORE'::text)) where id='$ORG_ID'" >/dev/null
  else q "update organisations set settings = settings - 'timezone' where id='$ORG_ID'" >/dev/null; fi
}
launch(){
  env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 "$B" >> "$OUT/day.log" 2>&1 &
  pid=$!; wait_s 2.5
}
trap 'restore_zone; kill $pid 2>/dev/null; org_settings_restore' EXIT
: > "$OUT/day.log"
launch

step "Sign in"
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
curl -s -o /dev/null -w "   approve: HTTP %{http_code}\n" -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 5

step "A. Clicking a row starts its project"
ui click "$P1" >/dev/null; wait_s 6; shows

step "B. Stop, then play: the clock carries on from the project's day, play resumes it"
ui click "Stop timer" >/dev/null; wait_s 3; echo "   stopped:"; shows
ui click "Start timer" >/dev/null; wait_s 4; echo "   started again:"; shows

step "C. Clicking another row switches in one step"
ui click "$P2" >/dev/null; wait_s 4; shows; entries

step "D. Clicking the running row stops it"
ui click "$P2" >/dev/null; wait_s 3; shows

step "E. Relaunch: play resumes the last project"
kill -TERM $pid; while kill -0 $pid 2>/dev/null; do wait_s 0.05; done
launch; wait_s 3
ui click "Start timer" >/dev/null; wait_s 4; shows

step "F. An entry from before the organisation's day began is split at the next refresh"
# A zone whose day began 30–100 minutes ago, and the running entry moved 2 hours back.
zone=$(python3 -c "
from datetime import datetime, timezone; from zoneinfo import ZoneInfo, available_timezones
now = datetime.now(timezone.utc)
for z in sorted(available_timezones()):
    t = now.astimezone(ZoneInfo(z)); m = t.hour * 60 + t.minute
    if 30 <= m <= 100 and '/' in z and not z.startswith('Etc'): print(z); break")
echo "   organisation zone set to $zone (day began $(TZ=$zone date +%H:%M) ago there)"
q "update organisations set settings = jsonb_set(settings, '{timezone}', to_jsonb('$zone'::text)) where id='$ORG_ID'" >/dev/null
q "update time_entries set \"startedAt\" = \"startedAt\" - interval '2 hours' where \"deviceId\"='$(device)' and \"endedAt\" is null" >/dev/null
wait_s 35; entries
restore_zone

step "Sign out"
ui click "Stop timer" >/dev/null 2>&1; wait_s 2; ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 3
grep -E "panicked|could not split" "$OUT/day.log" | sed 's/^/   log: /' | head -5
