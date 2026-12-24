"""Drives `hiday --resolver` for N seconds; prints hosts only, never full URLs or titles."""
import json, subprocess, sys, threading, time, collections
from urllib.parse import urlsplit
proc = subprocess.Popen([sys.argv[1], "--resolver"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)
seen = collections.Counter(); events = []
def host_of(raw):
    raw = raw.strip()
    return urlsplit(raw if "://" in raw else "https://" + raw).hostname or "?"
def reader():
    for line in proc.stdout:
        try: m = json.loads(line)
        except Exception: seen["non-json line on stdout!"] += 1; continue
        if m.get("ev") == "ready": events.append(f"ready caps={m['caps']}")
        elif m.get("ev") == "focus": seen[f"focus: {m['app'] or '?'}"] += 1
        elif m.get("ev") == "error": events.append(f"error {m['code']}")
        elif m.get("ok") is True and "url" in m: seen[f"url: {m['browser']} {host_of(m['url'])} ({m['ms']} ms)"] += 1
        elif m.get("ok") is False: seen["refused: " + m["message"].split("]")[0] + "]"] += 1
threading.Thread(target=reader, daemon=True).start()
end = time.time() + float(sys.argv[2]); i = 0
while time.time() < end:
    i += 1; proc.stdin.write(json.dumps({"id": i, "op": "resolve", "pid": 0, "hwnd": 0}) + "\n"); proc.stdin.flush(); time.sleep(2)
proc.stdin.write(json.dumps({"id": 999, "op": "ping"}) + "\n"); proc.stdin.flush(); time.sleep(0.5)
proc.stdin.close(); proc.wait(timeout=5)
print("\n".join(events)); [print(f"{n:>3}× {k}") for k, n in seen.most_common()]
print("exit code", proc.returncode)
