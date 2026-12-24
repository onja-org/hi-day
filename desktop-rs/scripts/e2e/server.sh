#!/usr/bin/env bash
# The self-hosted server setting on the login screen (main's server-url.ts):
# refused addresses say why, an address is saved only once a Hi Day server
# answers there, sign-in then pairs with it, it survives a relaunch, "Use
# the default" undoes it, and DESKTOP_API_URL locks it. Runs without
# DESKTOP_API_URL except in F. Same env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}
: "${PGPASSWORD:?set PGPASSWORD}"
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
STATE=$HOME/.config/hiday/setup-state.json
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
shows(){ ui dump | grep -E "Self-hosted|Server: |Use https|Could not reach|not a valid|Saved\. You|Set by DESKTOP_API_URL|push button: '(Save|Use the default)'" | sed "s/^ */   ui: /"; }
saved(){ python3 -c "import json;print(json.load(open('$STATE')).get('serverUrl'))" 2>/dev/null || echo None; }
launch(){ env -u DESKTOP_API_URL PATH="$D/bin:$PATH" WAYLAND_DISPLAY= "$@" "$B" >> "$OUT/server.log" 2>&1 & pid=$!; wait_s 3; }
relaunch(){ kill -TERM $pid; while kill -0 $pid 2>/dev/null; do wait_s 0.05; done; launch "$@"; }
# Slint's text field can't be typed into over AT-SPI (no EditableText), and
# synthetic keystrokes could land in another window. So an address is put in
# the field the way the app itself does — saved, then relaunched — and Save
# checks whatever the field holds, through the real validate/probe/save path.
seed(){ python3 -c "import json,os,sys;p=sys.argv[1];os.makedirs(os.path.dirname(p),exist_ok=True);s=json.load(open(p)) if os.path.exists(p) else {};s['serverUrl']=sys.argv[2];json.dump(s,open(p,'w'))" "$STATE" "$1"; }
trap 'kill $pid 2>/dev/null' EXIT
: > "$OUT/server.log"
launch

step "A. Collapsed, and named for the people it is for"
shows

step "B. An address in the field that won't do says why on Save"
seed "http://hiday.example.com"; relaunch; shows | grep -v push
ui click "Save" >/dev/null; wait_s 1; shows | grep -E "Use https"
seed "http://127.0.0.1:3009"; relaunch; ui click "Save" >/dev/null; wait_s 2; shows | grep -E "Could not reach"

step "C. One where a Hi Day server answers is saved, and sign-in pairs with it"
seed "http://127.0.0.1:3001/"; relaunch; ui click "Save" >/dev/null; wait_s 2; shows
echo "   saved: $(saved)"
ui click "Log in" >/dev/null; wait_s 1.5
echo "   pairing started: $(test -s "$HIDAY_E2E_OPENED" && echo yes || echo no)"
ui click "Cancel" >/dev/null 2>&1; wait_s 1

step "D. It survives a relaunch, and the section opens on its own"
relaunch; shows

step "E. Use the default undoes it"
ui click "Use the default" >/dev/null; wait_s 1; shows; echo "   saved: $(saved)"

step "F. DESKTOP_API_URL locks it"
relaunch DESKTOP_API_URL=http://localhost:3001; ui click "Self-hosted? Change server" >/dev/null 2>&1; wait_s 0.5; shows
