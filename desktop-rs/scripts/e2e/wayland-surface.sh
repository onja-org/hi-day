#!/usr/bin/env bash
# The window coming forward on Wayland (plan 1.1, 1.3), in a headless
# GNOME Shell of its own: a private session bus, runtime dir and settings,
# so nothing here reaches the real desktop. The shell is driven and read
# through its Eval (unsafe mode, which only this private shell is in).
# No backend: signed out, a cached 1-minute reminder sends "Not tracking
# time" every minute.
#
# A headless shell has had no input, so its clock for events reads 0, and
# the tokens it hands out are stamped 0: older than any focus, so the
# compositor answers them with "demands attention" instead. On a desktop a
# click's token carries the click's time. The script stands in for that by
# stamping tokens with the display server's time (the one call the shell
# makes them with, global.create_app_launch_context), and covers with
# that time too.
#
#   A. Covered by another app: clicking the notification brings it forward.
#   B. Minimised: the same.
#   C. Two reminders: the second replaces the first in the message tray.
#   D. Covered, a second launch: with a launcher's activation token it
#      comes forward; without one it stays where it is.
#   E. Closed to the tray: clicking the reminder brings it back, focused.
#   F. Covered, the tray icon clicked: with the panel's token it comes
#      forward; without one it stays where it is.
#   G. Quitting after all that exits as it does with no activation.
# The shell has no tray host, so a bare StatusNotifierWatcher
# (sni-watcher.js) stands in for one: the app's tray comes up, and the
# script clicks its item as a panel would.
set -u
. "$(dirname "$0")/guard.sh"
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
OUT=${TMPDIR:-/tmp}/hiday-e2e; mkdir -p "$OUT"

if [ "${1:-}" != inside ]; then
  G=$OUT/wayland; rm -rf "$G"; mkdir -p "$G/home" "$G/run"; chmod 700 "$G/run"
  exec env -i PATH=/usr/bin:/bin HOME="$G/home" XDG_CONFIG_HOME="$G/home/.config" XDG_DATA_HOME="$G/home/.local/share" \
    XDG_CACHE_HOME="$G/home/.cache" XDG_RUNTIME_DIR="$G/run" GSETTINGS_BACKEND=memory LANG="${LANG:-C.UTF-8}" \
    HIDAY_BIN="$B" G="$G" OUT="$OUT" dbus-run-session -- "$0" inside
fi

wait_s(){ timeout "$1" tail -f /dev/null; }
step(){ echo; echo "== $*"; }
gnome-shell --headless --wayland --no-x11 --virtual-monitor 1280x800 --wayland-display=hiday-test-0 --unsafe-mode > "$G/shell.log" 2>&1 & shell=$!
for _ in $(seq 60); do [ -S "$XDG_RUNTIME_DIR/hiday-test-0" ] && break; wait_s 0.25; done
export WAYLAND_DISPLAY=hiday-test-0; unset DISPLAY
wait_s 3
pids=()
trap 'kill "${pids[@]}" 2>/dev/null; kill $shell 2>/dev/null' EXIT

# The shell's answer to a line of JavaScript, unquoted.
js(){ gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell --method org.gnome.Shell.Eval "$1" \
  | sed -E "s/^\(true, '(.*)'\)$/\1/; s/^\"(.*)\"$/\1/"; }
WINDOWS='global.display.list_all_windows()'
focused(){ js 'global.display.focus_window?.get_title() ?? "nothing"'; }
app_window='global.display.list_all_windows().find(w => w.get_title() === "Hi Day")'
other_window='global.display.list_all_windows().find(w => w.get_title() !== "Hi Day")'
js 'const real = global.create_app_launch_context.bind(global); global.create_app_launch_context = (t, w) => real(t || global.display.get_current_time_roundtrip(), w); "ok"' >/dev/null
cover(){ js "$other_window.activate(global.display.get_current_time_roundtrip()); 'ok'" >/dev/null; wait_s 1; }
REMINDERS='[...Main.messageTray.getSources().flatMap(s => s.notifications)].filter(n => n.title === "Not tracking time")'
notices(){ js "$REMINDERS.length"; }
# Each reminder seen is marked, so the next one is told apart.
seen(){ js "$REMINDERS.forEach(n => (n._hidaySeen = true)); 'ok'" >/dev/null; }
wait_notice(){ for _ in $(seq 150); do [ "$(js "$REMINDERS.filter(n => !n._hidaySeen).length")" -gt 0 ] && return; wait_s 1; done; echo "   no reminder came"; }
click_notice(){ js "$REMINDERS.filter(n => !n._hidaySeen).at(-1)?.activate(); 'clicked'" >/dev/null; }

DATA=$XDG_CONFIG_HOME/hiday; mkdir -p "$DATA"
echo 0 > "$G/idle"
gjs -m "$D/sni-watcher.js" "$G/sni-items" & pids+=($!); wait_s 1
launch(){ env DESKTOP_API_URL=http://127.0.0.1:9 HIDAY_FAKE_IDLE_FILE="$G/idle" "$HIDAY_BIN" >> "$G/app.log" 2>&1 & pids+=($!); }
# Past the first-run step (its Continue would restart browsers): once, then quit.
launch; wait_s 4; kill -TERM "${pids[-1]}"; wait "${pids[-1]}" 2>/dev/null; plain_exit=$?
echo '{"autoStartTimer":false,"closeAction":"minimize","reminderSettings":{"delivery":"notification","intervalMinutes":1,"workingHoursPerDay":8.0}}' > "$DATA/setup-state.json"
launch; app=${pids[-1]}; wait_s 4
gnome-calculator > /dev/null 2>&1 & pids+=($!); wait_s 4
echo "   windows: $(js "$WINDOWS.map(w => w.get_title() + (w.get_client_type() === 0 ? ' (Wayland)' : ' (X11)')).join(', ')")"

step "A. Covered by another app: clicking the reminder brings it forward"
seen; cover; echo "   before: focused $(focused)"
wait_notice; echo "   reminder in the tray: $(notices)"
click_notice; wait_s 1.5; echo "   clicked: focused $(focused)"

step "B. Minimised: the same"
seen; js "$app_window.minimize(); 'ok'" >/dev/null; cover; wait_s 0.5
echo "   before: focused $(focused); minimised $(js "$app_window.minimized")"
wait_notice; click_notice; wait_s 1.5
echo "   clicked: focused $(focused); minimised $(js "$app_window.minimized")"

step "C. Two reminders: the second replaces the first"
seen; wait_notice; seen; wait_notice
echo "   'Not tracking time' in the message tray: $(notices)"

step "D. A second launch, covered: forward with a launcher's token, not without"
cover; env DESKTOP_API_URL=http://127.0.0.1:9 "$HIDAY_BIN" >> "$G/app.log" 2>&1; wait_s 1.5
echo "   no token: focused $(focused)"
cover; token=$(js 'global.create_app_launch_context(0, -1).get_startup_notify_id(null, [])')
env DESKTOP_API_URL=http://127.0.0.1:9 XDG_ACTIVATION_TOKEN="$token" "$HIDAY_BIN" >> "$G/app.log" 2>&1; wait_s 1.5
echo "   with a token: focused $(focused)"

step "E. Closed to the tray: clicking the reminder brings it back"
seen; js "$app_window.delete(global.display.get_current_time_roundtrip()); 'ok'" >/dev/null; wait_s 1
echo "   closed: window shown $(js "String(!!$app_window)"); focused $(focused)"
wait_notice; click_notice; wait_s 1.5
echo "   clicked: window shown $(js "String(!!$app_window)"); focused $(focused)"

step "F. The tray icon clicked, covered: forward with the panel's token, not without"
item=$(tail -1 "$G/sni-items" 2>/dev/null); echo "   tray item: ${item:-none}"
sni(){ gdbus call --session --dest "$item" --object-path /StatusNotifierItem --method "org.kde.StatusNotifierItem.$1" "${@:2}" >/dev/null; }
cover; sni Activate 0 0; wait_s 1.5
echo "   no token: focused $(focused)"
cover; token=$(js 'global.create_app_launch_context(0, -1).get_startup_notify_id(null, [])')
sni ProvideXdgActivationToken "$token"; sni Activate 0 0; wait_s 1.5
echo "   with a token: focused $(focused)"
grep -E '^window: (asked|activation)' "$G/app.log" | sort | uniq -c | sed 's/^ */   app: /'

step "G. Quitting after activations exits as without"
kill -TERM "$app"; wait "$app" 2>/dev/null; echo "   exit status $? (with no activation: $plain_exit)"
