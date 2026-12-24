#!/usr/bin/env bash
# The compact bar and the square (main's compact and mini views): switching
# between them and the full window, the window's size and frame following,
# pinned above other windows unless the tray preference is off, play/pause
# from the small views, and a dialog bringing the full window back. Same
# env as e2e.sh; see README.md.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt; rm -f "$HIDAY_E2E_OPENED"
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
win(){ for w in $(xwininfo -root -tree | grep -oE '^\s+0x[0-9a-f]+' | tr -d ' '); do xprop -id "$w" _NET_WM_PID 2>/dev/null | grep -q "= $pid\$" && xprop -id "$w" WM_PROTOCOLS 2>/dev/null | grep -q DELETE && { echo "$w"; return; }; done; }
geometry(){ local w; w=$(win); echo "$(xwininfo -id "$w" | awk '/Width:/{w=$2}/Height:/{h=$2}END{print w"x"h}'), frame: $(xprop -id "$w" _MOTIF_WM_HINTS 2>/dev/null | grep -qE '= 0x[0-9a-f]+, 0x[0-9a-f]+, 0x0,' && echo none || echo yes), above: $(xprop -id "$w" _NET_WM_STATE 2>/dev/null | grep -q ABOVE && echo yes || echo no)"; }
running(){ ui dump | grep -cE "push button: 'Stop timer'"; }
trap 'kill $pid 2>/dev/null' EXIT
mkdir -p "$HOME/.config/hiday"; echo '{}' > "$HOME/.config/hiday/setup-state.json"
env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 "$B" > "$OUT/views.log" 2>&1 & pid=$!; wait_s 3
ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
curl -s -o /dev/null -X POST -H "Cookie: access_token=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 5
step "Full window"; echo "   $(geometry)"
step "Compact bar: small, frameless, pinned; play starts the timer"
ui click "Switch to compact view" >/dev/null; wait_s 1; echo "   $(geometry)"
ui click "Start timer" >/dev/null; wait_s 3; echo "   timer running (bar shows Stop): $(running)"
step "The square"
ui click "Shrink to the smallest bar" >/dev/null; wait_s 1; echo "   $(geometry)"
ui click "Stop timer" >/dev/null; wait_s 3; echo "   stopped from the square: $(( $(running) == 0 ))"
step "Back to the bar, then the full window"
ui click "Back to the compact bar" >/dev/null; wait_s 1; echo "   bar: $(geometry)"
ui click "Open full window" >/dev/null; wait_s 1; echo "   full: $(geometry)"
step "Always on top off in the tray: the bar no longer floats"
python3 "$D/traymenu.py" "$pid" click "Always on top (compact views)" >/dev/null; wait_s 1
ui click "Switch to compact view" >/dev/null; wait_s 1; echo "   $(geometry)"
step "A question brings the full window back (a close with nothing remembered)"
python3 "$D/close_window.py" "$pid" >/dev/null; wait_s 1.5; echo "   $(geometry); asked: $(ui dump | grep -c 'Quit Hi Day?')"
ui click "Cancel" >/dev/null; ui click "Account menu" >/dev/null; ui click "Sign out" >/dev/null; wait_s 3
