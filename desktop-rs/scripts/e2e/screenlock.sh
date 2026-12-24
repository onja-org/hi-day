#!/usr/bin/env bash
# Website time stops behind a lock screen (Electron's 'lock-screen' to the
# URL engine): locking closes the open session there, nothing accrues
# while locked, and unlocking alone opens nothing — the next window
# activated does. Electron's mock resolver plays one Chrome page; the lock
# is simulated with HIDAY_FAKE_LOCK_FILE (the real watcher, on the
# screensaver's ActiveChanged, has an ignored unit test on a private bus).
# Same env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
MOCK=${HIDAY_MOCK_RESOLVER:-$ROOT/../desktop/src/main/url-capture/tests/mock-resolver.mjs}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
LOCK=$OUT/locked; echo 0 > "$LOCK"
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
device(){ q "select id from devices where \"deviceFingerprint\"='$(cat "$HOME/.config/hiday/device-fingerprint.txt")'"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
logged(){ grep -cE "$1" "$OUT/screenlock.log"; }

page='{"op":"resolve","action":"respond","response":{"url":"example.com/a","title":"Example A","browser":"chrome","private":false,"source":"atspi","confidence":"displayed","ms":3}}'
rules=$(for _ in $(seq 40); do printf '%s,' "$page"; done)
cat > "$OUT/lock-fixture.json" <<JSON
{
  "ready": { "platform": "mock", "caps": ["focus", "url"] },
  "events": [ { "afterMs": 4000, "event": { "ev": "focus", "pid": 111, "hwnd": 222, "app": "google-chrome", "title": "Example A" } } ],
  "rules": [ ${rules%,} ]
}
JSON

q "update organisations set settings = coalesce(settings,'{}'::jsonb) || '{\"appUrlTracking\":\"apps_urls\"}' where id='$ORG_ID'" >/dev/null
trap 'q "update organisations set settings = settings - '"'"'appUrlTracking'"'"' where id='"'"'$ORG_ID'"'"'" >/dev/null; kill $pid 2>/dev/null; org_settings_restore' EXIT
# Not the power-on auto-start: this run starts the timer itself.
mkdir -p "$HOME/.config/hiday"; echo '{"autoStartTimer":false}' > "$HOME/.config/hiday/setup-state.json"
env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 HIDAY_DEBUG_URL=1 HIDAY_FAKE_LOCK_FILE="$LOCK" \
  HIDAY_URL_RESOLVER="node $MOCK $OUT/lock-fixture.json" "$B" > "$OUT/screenlock.log" 2>&1 &
pid=$!; wait_s 2.5

step "Sign in and start the timer; the page is read"
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
curl -s -o /dev/null -w "   approve: HTTP %{http_code}\n" -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 5; ui click "$P1" >/dev/null; wait_s 14
echo "   sessions opened: $(logged 'url capture: Opened .*host=example.com')"

step "Lock for 15 s: the session closes at the lock and nothing accrues"
locked_at=$(date +%s); echo 1 > "$LOCK"; wait_s 15
echo "   locked logged: $(logged 'screen locked'); closed: $(logged 'url capture: Closed .*host=example.com'); opened while locked: $(( $(logged 'url capture: Opened .*host=example.com') - 1 ))"

step "Unlock: nothing reopens until a window is activated"
echo 0 > "$LOCK"; wait_s 8
echo "   unlocked logged: $(logged 'screen unlocked'); sessions opened in all: $(logged 'url capture: Opened .*host=example.com') (expect 1)"

step "Stop and sign out: the one session ends at the lock"
ui click "Stop timer" >/dev/null; wait_s 2; ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 6
q "select '   example.com active '||round(\"activeMs\"/1000.0)||'s, ended '||(extract(epoch from \"endedAt\")::bigint - $locked_at)||'s from the lock' from url_sessions where \"deviceId\"='$(device)' order by \"startedAt\""
