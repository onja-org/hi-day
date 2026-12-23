#!/usr/bin/env bash
# Time tracked offline that the server refuses: the dialog names it with its
# date, says the timer is stopped, and "Resume timer" starts one now. The
# refusal is real: a queued start 40 days back, past the 30 days a device
# may reach. Same env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
# The queue is written below as JSON: keep it unsealed (a dev-overrides build only).
export HIDAY_PLAIN_QUEUE=1
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
running(){ q "select to_char(te.\"startedAt\" at time zone 'UTC','YYYY-MM-DD HH24:MI') from time_entries te join memberships m on m.id=te.\"membershipId\" where m.\"userId\"='$USER_ID' and te.\"endedAt\" is null"; }
launch(){ env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 "$B" >> "$OUT/refusal.log" 2>&1 & pid=$!; wait_s 3; }
sign_in(){
  rm -f "$HIDAY_E2E_OPENED"
  ui click "Log in" >/dev/null; wait_s 1.5
  local code jwt; code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
  jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
  curl -s -o /dev/null -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
  wait_s 4.5
}
trap 'kill $pid 2>/dev/null' EXIT
: > "$OUT/refusal.log"

ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
PROJECT_ID=$(q "select id from projects where name='$P1' and \"organisationId\"='$ORG_ID' limit 1")
launch
ui dump | grep -q "push button: 'Log in'" && sign_in
ui dump | grep -q "push button: 'Stop timer'" && { ui click "Stop timer" >/dev/null; wait_s 2; }
kill -TERM "$pid"; while kill -0 "$pid" 2>/dev/null; do wait_s 0.1; done

step "A start queued offline 40 days back is refused → named with its date; Resume offered"
at=$(date -u -d '40 days ago' +%Y-%m-%dT%H:%M:%S.000Z)
printf '[{"type":"start","at":"%s","opId":"%s","owner":"user:%s|org:%s","projectId":"%s","localEntryId":"offline-refusal-e2e"}]' \
  "$at" "$(python3 -c 'import uuid;print(uuid.uuid4())')" "$USER_ID" "$ORG_ID" "$PROJECT_ID" > "$HOME/.config/hiday/pending-timer-ops.json"
echo "   queued start at $at (UTC)"
launch; wait_s 4
ui dump | grep -E "couldn't be saved|30 days|timer is stopped|by hand|Resume timer|Dismiss" | sed "s/^ */   ui: /"
echo "   queue left: $(python3 -c "import json;print(len(json.load(open('$HOME/.config/hiday/pending-timer-ops.json'))))" 2>/dev/null || echo 0)"

step "Resume timer starts one now, not 40 days back"
ui click "Resume timer" >/dev/null; wait_s 3
echo "   running since: $(running) UTC  (now $(date -u '+%Y-%m-%d %H:%M') UTC)"
echo "   dialog left: $(ui dump | grep -c "couldn't be saved")"
ui click "Stop timer" >/dev/null; wait_s 2
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 3
exit 0
