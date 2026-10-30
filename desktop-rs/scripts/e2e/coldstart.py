"""Launch-to-window time, seen from AT-SPI: launches argv[2:], waits for a
frame named argv[1] owned by that process tree, prints milliseconds."""
import os, subprocess, sys, time, gi
gi.require_version('Atspi', '2.0')
from gi.repository import Atspi

title, cmd = sys.argv[1], sys.argv[2:]
desktop = Atspi.get_desktop(0)
start = time.monotonic()
proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

def descendants(pid):
    out = subprocess.run(["pgrep", "-g", str(os.getpgid(pid))], capture_output=True, text=True).stdout.split()
    return {int(p) for p in out} | {pid}

found = None
while time.monotonic() - start < 20 and found is None:
    pids = descendants(proc.pid)
    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        try:
            if app is None or app.get_process_id() not in pids:
                continue
            for j in range(app.get_child_count()):
                f = app.get_child_at_index(j)
                if f is not None and f.get_role_name() in ("frame", "window") and title in (f.get_name() or ""):
                    found = (time.monotonic() - start) * 1000
        except Exception:
            pass
    time.sleep(0.01)
# Electron leaves helper processes (zygote, GPU): stop the whole group.
for pid in descendants(proc.pid):
    try:
        os.kill(pid, 15)
    except ProcessLookupError:
        pass
print(f"{found:.0f}" if found is not None else "timeout")
