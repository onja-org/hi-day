#!/usr/bin/env bash
# Tasks against a local backend: a row starts with no task, choosing one
# while running switches to it, choosing one while stopped is what play
# starts on, and play after a relaunch resumes the last project's task.
# Adds two tasks to the project for the run and removes them (and the
# entries on them) on exit. Same env as e2e.sh; see README.md.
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
shows(){ ui dump | grep -E "push button: 'Task: |list item: '(No task|E2E task [A-Za-z]+)'" | sed "s/^ */   ui: /"; }
entries(){ q "select '   db: '||p.name||' / '||coalesce(t.name,'no task')||'  '||to_char(te.\"startedAt\",'HH24:MI:SS.MS')||' → '||coalesce(to_char(te.\"endedAt\",'HH24:MI:SS.MS'),'running') from time_entries te join projects p on p.id=te.\"projectId\" left join tasks t on t.id=te.\"taskId\" where te.\"deviceId\"='$(device)' order by te.\"startedAt\", te.\"endedAt\" nulls last"; }
PROJECT_ID=$(q "select p.id from projects p join memberships m on m.\"organisationId\"=p.\"organisationId\" where m.\"userId\"='$USER_ID' and p.name='$P1' limit 1")
q "insert into tasks (name, \"projectId\", description) values ('E2E task Alpha', '$PROJECT_ID', null), ('E2E task Beta', '$PROJECT_ID', 'The second one')" >/dev/null
remove_tasks(){
  local ids="select id from tasks where \"projectId\"='$PROJECT_ID' and name like 'E2E task %'"
  q "delete from time_entry_pauses where \"timeEntryId\" in (select id from time_entries where \"taskId\" in ($ids))" >/dev/null
  q "delete from time_entries where \"taskId\" in ($ids)" >/dev/null
  q "delete from tasks where id in ($ids)" >/dev/null
}
launch(){
  env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 HIDAY_DEBUG_TIMER=1 "$B" >> "$OUT/tasks.log" 2>&1 &
  pid=$!; wait_s 2.5
}
trap 'kill $pid 2>/dev/null; wait_s 0.5; remove_tasks' EXIT
: > "$OUT/tasks.log"
launch

step "Sign in"
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
curl -s -o /dev/null -w "   approve: HTTP %{http_code}\n" -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 5

step "A. A row starts with no task"
ui click "$P1" >/dev/null; wait_s 3; shows

step "B. Choosing a task while running switches to it"
ui click-prefix "Task: " >/dev/null; wait_s 2; shows
ui click "E2E task Alpha" >/dev/null; wait_s 3; shows; entries

step "C. Choosing one while stopped is what play starts on"
ui click "Stop timer" >/dev/null; wait_s 2
ui click-prefix "Task: " >/dev/null; wait_s 2; ui click "E2E task Beta" >/dev/null; wait_s 1; shows
ui click "Start timer" >/dev/null; wait_s 3; shows; entries | tail -1

step "D. After a relaunch, play resumes the last project's task"
ui click "Stop timer" >/dev/null; wait_s 2
kill -TERM $pid; while kill -0 $pid 2>/dev/null; do wait_s 0.05; done
launch; wait_s 3; shows
ui click "Start timer" >/dev/null; wait_s 3; entries | tail -1

step "Sign out"
ui click "Stop timer" >/dev/null 2>&1; wait_s 2; ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 3
grep -E "timer action|panicked|could not list" "$OUT/tasks.log" | sed 's/^[0-9.]* /   log: /'
