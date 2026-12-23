#!/usr/bin/env bash
# Signing out with changes that haven't reached the server: warn, let the
# person stay; once reconnected, everything is sent and there is no
# warning; signing out anyway does what the warning said. Same env as
# e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
# The queue is read below as JSON: keep it unsealed (a dev-overrides build only).
export HIDAY_PLAIN_QUEUE=1
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
PROXY_PORT=3002
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
proxy_up(){ socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr TCP:localhost:3001 2>/dev/null & echo $! > "$OUT/proxy.pid"; wait_s 0.3; }
proxy_down(){ pkill -P "$(cat "$OUT/proxy.pid")" 2>/dev/null; kill "$(cat "$OUT/proxy.pid")" 2>/dev/null; wait_s 0.3; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
warning(){ ui dump | grep -E "Not everything has been sent|timer|activity record" | grep -vE "push button|^ *label: '(Stop|Start)'" | sed "s/^ */   ui: /"; }
signed_in(){ ui dump | grep -qE "push button: 'Account menu'" && echo yes || echo no; }
entries(){ q "select coalesce(p.name,'-')||'  '||to_char(te.\"startedAt\",'HH24:MI:SS')||' → '||coalesce(to_char(te.\"endedAt\",'HH24:MI:SS'),'running') from time_entries te left join projects p on p.id=te.\"projectId\" join memberships m on m.id=te.\"membershipId\" where m.\"userId\"='$USER_ID' and te.\"startedAt\" > now() - interval '10 minutes' order by te.\"startedAt\""; }
sign_in(){
  rm -f "$HIDAY_E2E_OPENED"
  ui click "Log in" >/dev/null; wait_s 1.5
  local code jwt; code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
  jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
  curl -s -o /dev/null -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
  wait_s 4.5
}
trap 'proxy_down; kill $pid 2>/dev/null' EXIT

proxy_up
env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:$PROXY_PORT HIDAY_QUEUE_FLUSH_MS=600000 "$B" > "$OUT/signout.log" 2>&1 &
pid=$!; wait_s 2.5
sign_in

step "Offline with a running timer, two queued timer changes and queued activity → warning"
ui click "$P1" >/dev/null; wait_s 3
proxy_down
ui click "Stop timer" >/dev/null; wait_s 2; ui click "Start timer" >/dev/null; wait_s 11
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 4
warning

step "Stay signed in → warning gone, still signed in"
ui click "Stay signed in" >/dev/null; wait_s 1
echo "   warning shown: $(ui dump | grep -c 'Not everything has been sent'); signed in: $(signed_in)"

step "Reconnected → sign out sends everything first, no warning"
proxy_up; wait_s 1
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 5
echo "   warning shown: $(ui dump | grep -c 'Not everything has been sent'); signed in: $(signed_in)"
entries | sed 's/^/   db: /'

step "Offline again → Sign out anyway does what the warning said"
sign_in
ui click "$P1" >/dev/null; wait_s 3
proxy_down; ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 4
warning | head -2
ui click "Sign out anyway" >/dev/null; wait_s 4
echo "   signed in: $(signed_in); queued timer changes kept: $(python3 -c "import json;print(len(json.load(open('$HOME/.config/hiday/pending-timer-ops.json'))))" 2>/dev/null || echo 0)"
entries | tail -1 | sed 's/^/   db (left running, as warned): /'
signed_out_at=$(date -u +%T)
proxy_up

step "Same person signs in again → the queued pause ends the entry when they signed out (≈ $signed_out_at UTC)"
wait_s 3; sign_in; wait_s 3
entries | tail -1 | sed 's/^/   db: /'
echo "   queued timer changes left: $(python3 -c "import json;print(len(json.load(open('$HOME/.config/hiday/pending-timer-ops.json'))))" 2>/dev/null || echo 0)"
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 3
exit 0
