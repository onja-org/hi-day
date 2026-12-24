#!/usr/bin/env bash
# The window coming forward (plan 1.1–1.3), on a virtual X display with
# its own window manager (docker/wm.Dockerfile: Xvfb and openbox), never
# the real screen. Each check prints where the window stands: viewable,
# on top of the stacking order, the active window, and the urgency hint.
#
#   A. Covered by another window, a second launch brings it forward.
#   B. Minimised, the same.
#   C. Closed to the tray, the tray's "Open Hi Day" brings it forward.
# Signed in (needs the backend, as the other scripts; SIGNED_OUT=1 skips):
#   D. The idle question while covered, someone away: raised and active.
#   E. The same with no window manager, so nothing grants focus: the
#      urgency hint is set, and cleared once the window is focused.
#   F. Screenshots switched on mid-session, someone active: a
#      notification only, the window left where it is; then someone
#      away: raised, and the banner says why.
#   G. Reopened from the tray after a web start: the window shows it at
#      once, not at the next 30 s poll (1.2).
#   H. Tray Stop then Start: the second notification replaces the first
#      (1.3; read off the session bus, CloseNotification before Notify).
#   I. A "Not tracking time" notification, then an alert-style reminder
#      that raises the window: once it's been looked at (focused after
#      the 5 s dwell), the notification is taken back (1.3).
set -u
. "$(dirname "$0")/guard.sh"
# ONLY="A G" runs just those (signing in happens whenever any of D–H runs).
want(){ [ -z "${ONLY:-}" ] || [[ " $ONLY " == *" $1 "* ]]; }
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
N=${HIDAY_WM_DISPLAY:-99}
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"; export HIDAY_E2E_OPENED=$OUT/opened-urls.txt
DATA=${XDG_CONFIG_HOME:-$HOME/.config}/hiday
IDLE=$OUT/surface-idle; echo 0 > "$IDLE"
wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
ui(){ python3 "$D/ui.py" "$pid" "$@"; }
tray(){ python3 "$D/traymenu.py" "$pid" "$@"; }
X(){ docker exec -e DISPLAY=:$N hiday-wm "$@"; }
wm_on(){ docker exec -d -e DISPLAY=:$N hiday-wm openbox; WM=1; wait_s 1; }
wm_off(){ docker exec hiday-wm pkill openbox; WM=; wait_s 1; }

[ -e /tmp/.X11-unix/X$N ] && { echo "display :$N is taken (set HIDAY_WM_DISPLAY)"; exit 1; }
docker run -d --rm --name hiday-wm -v /tmp/.X11-unix:/tmp/.X11-unix hiday-rs-wm \
  Xvfb :$N -screen 0 1280x800x24 -nolisten tcp >/dev/null
until [ -e /tmp/.X11-unix/X$N ]; do wait_s 0.2; done
export DISPLAY=:$N
wm_on
# Something to be covered by: a full-screen window of another app.
docker exec -d -e DISPLAY=:$N hiday-wm xlogo -geometry 1280x800+0+0
wait_s 1

launch(){
  env PATH="$D/bin:$PATH" WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 HIDAY_FAKE_IDLE_FILE="$IDLE" \
    HIDAY_IDLE_POLL_MS=1000 "$B" >> "$OUT/surface.log" 2>&1 &
  pid=$!; wait_s 3
}
second_launch(){ env WAYLAND_DISPLAY= DESKTOP_API_URL=http://localhost:3001 "$B" >> "$OUT/surface.log" 2>&1; wait_s 1.5; }
cleanup(){
  kill "$pid" 2>/dev/null; kill "$monitor" 2>/dev/null
  [ -n "${ORG_ID:-}" ] && org_settings_restore
  # Its socket is on the host's /tmp/.X11-unix, and Xvfb killed doesn't
  # remove it.
  docker exec hiday-wm rm -f /tmp/.X11-unix/X$N 2>/dev/null
  docker rm -f hiday-wm >/dev/null 2>&1
}
monitor=; trap cleanup EXIT

# This process's own top-level window: the one taking WM_DELETE_WINDOW.
appwin(){
  for w in $(xwininfo -root -tree | grep -oE '^\s+0x[0-9a-f]+' | tr -d ' '); do
    p=$(xprop -id "$w" _NET_WM_PID WM_PROTOCOLS 2>/dev/null)
    [[ $p == *"= $pid"* && $p == *WM_DELETE_WINDOW* ]] && { echo "$w"; return; }
  done
}
cover(){ # the other app takes the screen and the focus
  local w; w=$(X xdotool search --class xlogo | head -1)
  if [ -n "$WM" ]; then X xdotool windowactivate --sync "$w"
  else X xdotool windowraise "$w" windowfocus "$w"; fi
  wait_s 0.5
}
where(){
  local w top active viewable urgent; w=$(appwin)
  [ -z "$w" ] && { echo "   $1: no window"; return; }
  top=$(xprop -root _NET_CLIENT_LIST_STACKING 2>/dev/null | grep -oE '0x[0-9a-f]+' | tail -1)
  active=$(xprop -root _NET_ACTIVE_WINDOW 2>/dev/null | grep -oE '0x[0-9a-f]+' | head -1)
  viewable=$(xwininfo -id "$w" | grep -q IsViewable && echo yes || echo no)
  urgent=$(xprop -id "$w" WM_HINTS 2>/dev/null | grep -qi urgency && echo yes || echo no)
  # Only a window manager keeps the root's stacking and active lists.
  if [ -z "$WM" ]; then printf '   %s: viewable %s, urgent %s (no window manager)\n' "$1" "$viewable" "$urgent"; return; fi
  printf '   %s: viewable %s, on top %s, active %s, urgent %s\n' "$1" "$viewable" \
    "$([ -n "$top" ] && [ $((top)) = $((w)) ] && echo yes || echo no)" \
    "$([ -n "$active" ] && [ $((active)) = $((w)) ] && echo yes || echo no)" "$urgent"
}

mkdir -p "$DATA"; echo '{"autoStartTimer":false}' > "$DATA/setup-state.json"
: > "$OUT/surface.log"; launch
where "launched"

if want A; then
step "A. Covered: a second launch brings it forward"
cover; where "covered"
second_launch; where "after"

fi
if want B; then
step "B. Minimised: a second launch brings it back and forward"
X xdotool windowminimize --sync "$(appwin)"; wait_s 0.5; where "minimised"
second_launch; where "after"

fi
if want C; then
step "C. Closed to the tray: Open Hi Day brings it forward"
python3 "$D/close_window.py" "$pid" >/dev/null; wait_s 1
ui click "Minimise to tray" >/dev/null; wait_s 1; cover; where "in the tray"
tray click "Open Hi Day" >/dev/null; wait_s 1.5; where "after"

fi
[ -n "${SIGNED_OUT:-}" ] && exit 0
want D || want E || want F || want G || want H || want I || exit 0

BACKEND_ENV=${HIDAY_BACKEND_ENV:?set HIDAY_BACKEND_ENV}
USER_ID=${HIDAY_E2E_USER_ID:?set HIDAY_E2E_USER_ID}; P1=${HIDAY_E2E_PROJECT:?set HIDAY_E2E_PROJECT}
: "${PGPASSWORD:?set PGPASSWORD}"
q(){ psql -h localhost -U postgres -d "${HIDAY_E2E_DB:-workforce_monitoring}" -At -c "$1"; }
ORG_ID=$(q "select m.\"organisationId\" from memberships m where m.\"userId\"='$USER_ID' limit 1")
. "$D/org-settings.sh"; org_settings_save
q "update organisations set settings = coalesce(settings,'{}'::jsonb) || '{\"idleThresholdMinutes\":1,\"screenshotsEnabled\":false}' where id='$ORG_ID'" >/dev/null
jwt=$(python3 "$D/jwt.py" "$BACKEND_ENV" "$USER_ID")
running(){ q "select count(*) from time_entries te join memberships m on m.id=te.\"membershipId\" where m.\"userId\"='$USER_ID' and te.\"endedAt\" is null"; }
# A web start is on no device, so quitting doesn't end it: a run left behind.
q "update time_entries te set \"endedAt\" = now() from memberships m where m.id = te.\"membershipId\" and m.\"userId\" = '$USER_ID' and te.\"endedAt\" is null" >/dev/null
# And the hour G added last time, or the server refuses this run's overlap.
q "delete from time_entries te using memberships m where m.id = te.\"membershipId\" and m.\"userId\" = '$USER_ID' and te.type = 'manual' and te.\"startedAt\" > now() - interval '1 day'" >/dev/null

ui click "Log in" >/dev/null; wait_s 1.5
code=$(sed -E 's/.*code=//' "$HIDAY_E2E_OPENED" | tail -1)
curl -s -o /dev/null -X POST -H "Cookie: access_token=$jwt" -H "Content-Type: application/json" -d '{}' "localhost:3001/device-pairing/$code/approve"
wait_s 4.5
ui click "$P1" >/dev/null; wait_s 2; echo "   signed in; running: $(running)"

idle_question(){ # covered, away past the 1 min threshold: the question
  cover; wait_s 62; echo 75 > "$IDLE"; wait_s 4
  echo "   asked: $(ui dump | grep -c "You were away")"
}
answer(){ echo 0 > "$IDLE"; wait_s 1.5; ui click "Keep it — I was working" >/dev/null; wait_s 2; }

if want D; then
step "D. The idle question, someone away, covered: raised and active"
idle_question; where "asked"; answer

fi
if want E; then
step "E. No window manager to grant focus: urgency, cleared on focus"
wm_off; idle_question; where "asked"
X xdotool windowfocus "$(appwin)"; wait_s 1; where "focused"
answer; wm_on

fi
if want F; then
step "F. Screenshots switched on mid-session: left alone while active elsewhere; raised with the banner when away"
# Away a minute (so the window is raised, not just notified), without that
# minute being an idle stretch to ask about.
q "update organisations set settings = settings || '{\"idleThresholdMinutes\":10}' where id='$ORG_ID'" >/dev/null
wait_s 16; cover; echo 0 > "$IDLE"
banner(){ ui dump | grep -c "label: 'Screenshot capture has been enabled by your admin.'"; }
q "update organisations set settings = settings || '{\"screenshotsEnabled\":true}' where id='$ORG_ID'" >/dev/null
wait_s 18; where "active elsewhere"; echo "   banner: $(banner)"
q "update organisations set settings = settings || '{\"screenshotsEnabled\":false}' where id='$ORG_ID'" >/dev/null
wait_s 18; echo 75 > "$IDLE"
q "update organisations set settings = settings || '{\"screenshotsEnabled\":true}' where id='$ORG_ID'" >/dev/null
wait_s 18; where "away"
ui dump | grep -oE "label: 'Screenshot capture has been enabled by your admin.'" | sed 's/^/   ui: /'
echo 0 > "$IDLE"
q "update organisations set settings = settings || '{\"screenshotsEnabled\":false}' where id='$ORG_ID'" >/dev/null

fi
if want G; then
step "G. Reopened from the tray after time added on the web: shown at once (1.2)"
today(){ ui dump | grep -oE "Today [0-9:]+" | head -1; }
hours(){ today | grep -oE '[0-9]+:' | head -1 | tr -d :; }
# Stopped, so the total holds still unless something changes it.
ui dump | grep -q "push button: 'Stop timer'" && { ui click "Stop timer" >/dev/null; wait_s 2; }
python3 "$D/close_window.py" "$pid" >/dev/null; wait_s 1; ui click "Minimise to tray" >/dev/null; wait_s 1
echo "   hidden: $(today)"
p1=$(q "select p.id from projects p where p.name='$P1' and p.\"organisationId\"='$ORG_ID' limit 1")
public_id=$(q "select \"publicId\" from organisations where id='$ORG_ID'")
from=$(date -u -d '-3 hours' +%FT%T.000Z); to=$(date -u -d '-2 hours' +%FT%T.000Z)
curl -s -o /dev/null -w "   an hour added on the web: HTTP %{http_code}\n" -X POST -H "Cookie: access_token=$jwt" \
  -H "Content-Type: application/json" -d "{\"startedAt\":\"$from\",\"endedAt\":\"$to\",\"reason\":\"e2e\"}" \
  "localhost:3001/organisations/$public_id/projects/$p1/time-entries"
# The status poll is every 30 s: within 2 s is the reopen's own read (or,
# about one time in fifteen, a poll that happened to fall there).
before=$(hours); t0=$(date +%s.%N); tray click "Open Hi Day" >/dev/null
shown=; for _ in $(seq 20); do now=$(hours); [ -n "$now" ] && [ $((10#$now)) -gt $((10#$before)) ] && { shown=$(echo "$(date +%s.%N) - $t0" | bc); break; }; wait_s 0.25; done
if [ -n "$shown" ]; then echo "   reopened: $(today), after ${shown}s"; else echo "   reopened: $(today), unchanged after 5 s"; fi
fi
if want H; then
step "H. Tray Stop then Start: the second notification replaces the first (1.3)"
tray click "$P1" >/dev/null; wait_s 3   # running again after G
dbus-monitor --session "type='method_call',interface='org.freedesktop.Notifications'" > "$OUT/surface-dbus.txt" 2>/dev/null & monitor=$!
wait_s 0.5
tray click "Stop timer" >/dev/null; wait_s 3; tray click "Start timer" >/dev/null; wait_s 3
kill "$monitor" 2>/dev/null; monitor=
# The app's own calls only (the shell relays each Notify onwards), with
# the body shown and the id a CloseNotification names.
awk '/^method call/ { ours = /destination=org.freedesktop.Notifications/; m = $0; sub(/.*member=/, "", m); if (ours) printf "   bus: %s", m; n = 0; next }
     ours && m == "Notify" && /^   string/ && ++n == 4 { sub(/^ *string /, ""); print " " $0 }
     ours && m == "CloseNotification" && /^   uint32/ { print " " $2 }' "$OUT/surface-dbus.txt"
tray click "Stop timer" >/dev/null; wait_s 2
fi
if want I; then
step "I. A reminder that raised the window, once looked at, takes its notification back (1.3)"
ui dump | grep -q "push button: 'Stop timer'" && { ui click "Stop timer" >/dev/null; wait_s 2; }
dbus-monitor --session "type='method_call',interface='org.freedesktop.Notifications'" > "$OUT/surface-dbus-i.txt" 2>/dev/null & monitor=$!
q "update organisations set settings = settings || '{\"reminderIntervalMinutes\":1,\"reminderDelivery\":\"notification\"}' where id='$ORG_ID'" >/dev/null
for _ in $(seq 150); do grep -q '"Not tracking time"' "$OUT/surface-dbus-i.txt" && break; wait_s 1; done
echo "   notified at $(date +%T)"
q "update organisations set settings = settings || '{\"reminderDelivery\":\"alert\"}' where id='$ORG_ID'" >/dev/null
cover
for _ in $(seq 120); do ui dump | grep -q "You have not tracked" && break; wait_s 1; done
where "alerted at $(date +%T)"
wait_s 6; cover; echo "   covered again, past the dwell, at $(date +%T)"; wait_s 2
X xdotool windowactivate --sync "$(appwin)"; wait_s 2; where "focused at $(date +%T)"
kill "$monitor" 2>/dev/null; monitor=
awk '/^method call/ { ours = /destination=org.freedesktop.Notifications/; m = $0; sub(/.*member=/, "", m); t = $0; sub(/^method call time=/, "", t); sub(/[.].*/, "", t); n = 0; next }
     ours && m == "Notify" && /^   string/ && ++n == 3 { s = $0; sub(/^ *string /, "", s); if (s == "\"Not tracking time\"") print t, "Notify", s }
     ours && m == "CloseNotification" && /^   uint32/ { print t, "CloseNotification", $2 }' "$OUT/surface-dbus-i.txt" \
  | while read -r t what rest; do echo "   bus: $what $rest at $(date -d "@$t" +%T)"; done
ui click "Not now" >/dev/null
fi
