#!/usr/bin/env bash
# Closing the window (main's close prompt), with a tray host: "Quit Hi
# Day?" with Minimise to tray / Quit / Cancel and Remember my choice; a
# remembered choice skips the question, and the tray's "Ask before closing
# again" brings it back. The close is the WM_DELETE_WINDOW a close button
# sends (close_window.py). No backend needed: signed out is enough.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
close(){ python3 "$D/close_window.py" "$pid" >/dev/null; wait_s 1.5; }
asked(){ ui dump 2>/dev/null | grep -c "Quit Hi Day?"; }
visible(){ # this process's own window (the Electron app's is also "Hi Day")
  for w in $(xwininfo -root -tree | grep -oE '^\s+0x[0-9a-f]+' | tr -d ' '); do
    xprop -id "$w" _NET_WM_PID 2>/dev/null | grep -q "= $pid\$" && xwininfo -id "$w" | grep -q IsViewable && { echo yes; return; }
  done; echo no; }
alive(){ kill -0 $pid 2>/dev/null && echo yes || echo no; }
launch(){ env WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 "$B" > "$OUT/close.log" 2>&1 & pid=$!; wait_s 3; }
trap 'kill $pid 2>/dev/null' EXIT
mkdir -p "$HOME/.config/hiday"; echo '{}' > "$HOME/.config/hiday/setup-state.json"
launch

step "A. Close asks; Cancel keeps the window"
close; echo "   asked: $(asked)"; ui click "Cancel" >/dev/null; wait_s 0.5
echo "   asked after Cancel: $(asked); window visible: $(visible); running: $(alive)"

step "B. Minimise to tray hides it and keeps running"
close; ui click "Minimise to tray" >/dev/null; wait_s 1
echo "   window visible: $(visible); running: $(alive)"

step "C. Remembered: Quit, with Remember my choice ticked"
python3 "$D/traymenu.py" "$pid" click "Open Hi Day" >/dev/null; wait_s 1
close; ui click "Remember my choice" >/dev/null 2>&1 || python3 - "$pid" <<'PY'
import sys, gi
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi
pid = int(sys.argv[1]); d = Atspi.get_desktop(0)
app = next(d.get_child_at_index(i) for i in range(d.get_child_count()) if d.get_child_at_index(i).get_process_id() == pid)
def walk(n):
    yield n
    for i in range(n.get_child_count()):
        c = n.get_child_at_index(i)
        if c: yield from walk(c)
for n in walk(app):
    if n.get_name() == "Remember my choice" and n.get_action_iface():
        n.get_action_iface().do_action(0); break
PY
wait_s 0.3; ui click "Quit" >/dev/null; wait_s 3
echo "   running: $(alive); remembered: $(python3 -c "import json;print(json.load(open('$HOME/.config/hiday/setup-state.json')).get('closeAction'))")"

step "D. Next time closing quits without asking; the tray offers to ask again"
launch; python3 "$D/traymenu.py" "$pid" dump | grep -E "Ask before closing again" | sed 's/^ */   tray: /'
close; wait_s 2; echo "   running after close: $(alive)"

step "E. Ask before closing again brings the question back"
launch; python3 "$D/traymenu.py" "$pid" click "Ask before closing again" >/dev/null; wait_s 1
close; echo "   asked: $(asked)"; ui click "Quit" >/dev/null; wait_s 3; echo "   running: $(alive)"
