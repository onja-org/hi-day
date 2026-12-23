#!/usr/bin/env bash
# URL capture end to end with no real browser: the Electron agent's own
# scripted mock side-car (desktop/src/main/url-capture/tests/mock-resolver.mjs)
# drives the whole Rust agent — focus, heartbeat re-reads, a rejected
# search phrase, an unreadable address bar, a private window and a crash —
# and what lands in the backend's url_sessions is checked. Sets the org's
# appUrlTracking to apps_urls for the run; removes it again on exit.
# Same env as e2e.sh, plus node on PATH. Prints hosts only.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
MOCK=${HIDAY_MOCK_RESOLVER:-$ROOT/../desktop/src/main/url-capture/tests/mock-resolver.mjs}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -F ' | ' -c "$1"; }
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
device(){ q "select id from devices where \"deviceFingerprint\"='$(cat "$HOME/.config/hiday/device-fingerprint.txt")'"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }

resolved(){ printf '{"op":"resolve","action":"respond","response":{"url":"%s","title":"%s","browser":"chrome","private":%s,"source":"atspi","confidence":"displayed","ms":3}}' "$1" "$2" "$3"; }
cat > "$OUT/url-fixture.json" <<EOF
{
  "ready": { "platform": "mock", "caps": ["focus", "url"] },
  "events": [ { "afterMs": 8000, "event": { "ev": "focus", "pid": 111, "hwnd": 222, "app": "google-chrome", "title": "Example A" } } ],
  "rules": [
    $(resolved example.com/a "Example A" false), $(resolved example.com/a "Example A" false), $(resolved example.com/a "Example A" false),
    $(resolved github.com/onja/agent/issues/42 "Issue 42" false), $(resolved github.com/onja/agent/issues/42 "Issue 42" false),
    $(resolved "how do I center a div" "search" false),
    { "op": "resolve", "action": "error", "message": "[no-address-bar] nothing readable" },
    $(resolved secret.example.com/private-page "Private" true), $(resolved secret.example.com/private-page "Private" true),
    { "op": "resolve", "action": "crash" }
  ]
}
EOF

q "update organisations set settings = coalesce(settings,'{}'::jsonb) || '{\"appUrlTracking\":\"apps_urls\"}' where id='$ORG_ID'" >/dev/null
trap 'q "update organisations set settings = settings - '"'"'appUrlTracking'"'"' where id='"'"'$ORG_ID'"'"'" >/dev/null; kill $pid 2>/dev/null; org_settings_restore' EXIT
env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 HIDAY_DEBUG_URL=1 \
  HIDAY_URL_RESOLVER="node $MOCK $OUT/url-fixture.json" "$B" > "$OUT/url.log" 2>&1 &
pid=$!; wait_s 2.5

step "Sign in and start the timer before the mock's first focus event"
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
curl -s -o /dev/null -w "   approve: HTTP %{http_code}\n" -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 4.5
ui click "$P1" >/dev/null
echo "   resolver started: $(grep -c . <(pgrep -f mock-resolver.mjs)) mock process"

step "Let the script play out (~75s: pages, search phrase, unreadable, private, crash + restart)"
wait_s 75
echo "   resolver processes now: $(pgrep -f mock-resolver.mjs | wc -l) (restarted after the crash: $(pgrep -f mock-resolver.mjs | head -1))"
q "select '   heartbeat url capture: '||coalesce(\"urlCaptureStatus\"::text,'-') from devices where id='$(device)'"

step "Stop and sign out → everything syncs"
ui click "Stop timer" >/dev/null; wait_s 2; ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 6
q "select '   '||rpad(case when private then '(private)' else host end,24)||' path='||coalesce(path,'-')||' active='||\"activeMs\"||'ms conf='||confidence||' src='||source||' private='||coalesce(private::text,'null')||' url_len='||length(url) from url_sessions where \"deviceId\"='$(device)' order by \"startedAt\""
q "select '   private rows still carrying a url or host: '||count(*) from url_sessions where \"deviceId\"='$(device)' and private and (url<>'' or host<>'')"
q "select '   rows with a search phrase as host: '||count(*) from url_sessions where \"deviceId\"='$(device)' and host like '% %'"
grep -E "url capture: (Opened|Closed|Checkpoint)|url resolver|url sync" "$OUT/url.log" | sed -E 's/ [0-9a-f-]{36}//' | sort | uniq -c | sed 's/^/   log: /'
