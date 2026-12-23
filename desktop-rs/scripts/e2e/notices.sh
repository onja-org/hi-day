#!/usr/bin/env bash
# Two things the person is told, against a local backend:
#   A. an admin switching Projects off and on mid-session: "Projects are
#      now off/on", with Electron's wording;
#   B. capture paused after a week with no word from the server: the
#      banner, gone once the server answers again. The week is simulated by
#      backdating the cached last contact while offline.
# Same env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}
: "${PGPASSWORD:?set PGPASSWORD}"
PROXY_PORT=3002
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
CACHE=$HOME/.config/hiday/offline-cache.json
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
proxy_up(){ socat TCP-LISTEN:$PROXY_PORT,fork,reuseaddr TCP:localhost:3001 2>/dev/null & echo $! > "$OUT/proxy.pid"; wait_s 0.3; }
proxy_down(){ pkill -P "$(cat "$OUT/proxy.pid")" 2>/dev/null; kill "$(cat "$OUT/proxy.pid")" 2>/dev/null; wait_s 0.3; }
ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
shows(){ ui dump | grep -E "Projects are now|Your admin turned|are paused until" | sed "s/^ */   ui: /"; }
trap 'q "update organisations set settings = settings - '"'"'projectsEnabled'"'"' where id='"'"'$ORG_ID'"'"'" >/dev/null; proxy_down; kill $pid 2>/dev/null; org_settings_restore' EXIT
mkdir -p "$HOME/.config/hiday"; echo '{"autoStartTimer":false}' > "$HOME/.config/hiday/setup-state.json"
proxy_up
env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:$PROXY_PORT "$B" > "$OUT/notices.log" 2>&1 & pid=$!; wait_s 3
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
curl -s -o /dev/null -X POST -H "Cookie: access_token=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 5

step "A. Projects switched off, then on, by an admin"
q "update organisations set settings = coalesce(settings,'{}'::jsonb) || '{\"projectsEnabled\":false}' where id='$ORG_ID'" >/dev/null; wait_s 33; shows
ui click "Got it" >/dev/null; wait_s 1
q "update organisations set settings = settings || '{\"projectsEnabled\":true}' where id='$ORG_ID'" >/dev/null; wait_s 33; shows
ui click "Got it" >/dev/null; wait_s 1

step "B. Offline with the last word from the server 8 days old: capture paused"
proxy_down; wait_s 1
python3 -c "
import json, datetime
p='$CACHE'; s=json.load(open(p))
s['lastContactAt'] = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=8)).strftime('%Y-%m-%dT%H:%M:%S.000Z')
json.dump(s, open(p, 'w'))"
wait_s 33; shows
echo "   (back online)"; proxy_up; wait_s 33; echo "   banner after reconnecting: $(shows | grep -c 'are paused until')"
ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 3
