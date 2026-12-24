#!/usr/bin/env bash
# See README.md. usage: e2e.sh [x11|wayland]
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV to the backend .env holding JWT_SECRET}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; PROJECT=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
[ -f "$OUT/app.pid" ] && kill "$(cat "$OUT/app.pid")" 2>/dev/null; wait_s 0.5; rm -f "$HIDAY_E2E_OPENED"
envs=(PATH="$D/bin:$PATH" DESKTOP_API_URL=http://localhost:3001 HIDAY_DEBUG_TIMER=1)
[ "${1:-x11}" = x11 ] && envs+=(WAYLAND_DISPLAY=)
env "${envs[@]}" "$B" > "$OUT/app.log" 2>&1 & pid=$!; echo "$pid" > "$OUT/app.pid"; wait_s 2
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
ui click "Log in" && wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
curl -s -o /dev/null -w "approve: HTTP %{http_code}\n" -X POST -H "Cookie: access_token=$jwt" \
  -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 4.5
ui dump | grep -E "list item" | sed 's/^ */  /'
ui click "$PROJECT"; wait_s 2
running(){ q "select extract(epoch from now()-te.\"startedAt\")::int from time_entries te join memberships m on m.id=te.\"membershipId\" where m.\"userId\"='$USER_ID' and te.\"endedAt\" is null"; }
for i in 1 2 3; do echo "  shown $(ui dump | grep -oE "[0-9]{2}:[0-9]{2}:[0-9]{2}" | head -1)  server $(running)s"; wait_s 2; done
cpu0=$(awk '{print $14+$15}' /proc/$pid/stat); wait_s "${HIDAY_E2E_CPU_SECONDS:-30}"; cpu1=$(awk '{print $14+$15}' /proc/$pid/stat)
echo "CPU with timer running over ${HIDAY_E2E_CPU_SECONDS:-30}s: $(echo "scale=2; ($cpu1-$cpu0)/$(getconf CLK_TCK)/${HIDAY_E2E_CPU_SECONDS:-30}*100" | bc)% of one core"
echo "PSS: $(awk '/^Pss:/{printf "%.1fMB", $2/1024}' /proc/$pid/smaps_rollup)"
ui click "Stop timer"; wait_s 1.5
q "select 'last entry: '||p.name||', '||extract(epoch from te.\"endedAt\"-te.\"startedAt\")::int||'s' from time_entries te join projects p on p.id=te.\"projectId\" join memberships m on m.id=te.\"membershipId\" where m.\"userId\"='$USER_ID' order by te.\"startedAt\" desc limit 1"
ui click "Account menu" >/dev/null; ui click "Sign out"; wait_s 2
echo "data dir after sign-out: $(ls ~/.config/hiday | tr '\n' ' ')"
kill "$pid" 2>/dev/null
