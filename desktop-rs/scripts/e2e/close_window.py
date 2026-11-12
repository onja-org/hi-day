"""Asks the X11 window of process <pid> to close, as its close button does
(a WM_DELETE_WINDOW client message). For e2e runs rendering through X11."""
import ctypes, subprocess, sys, re

pid = sys.argv[1]
tree = subprocess.run(["xwininfo", "-root", "-tree"], capture_output=True, text=True).stdout
window = None
for wid in re.findall(r"^\s+(0x[0-9a-f]+) ", tree, re.M):
    props = subprocess.run(["xprop", "-id", wid, "_NET_WM_PID", "WM_PROTOCOLS"], capture_output=True, text=True).stdout
    if f"_NET_WM_PID(CARDINAL) = {pid}" in props and "WM_DELETE_WINDOW" in props:
        window = int(wid, 16)
        break
if window is None:
    sys.exit("no window for that process")

x = ctypes.cdll.LoadLibrary("libX11.so.6")
x.XOpenDisplay.restype = ctypes.c_void_p
x.XInternAtom.restype = ctypes.c_ulong
x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
display = x.XOpenDisplay(None)
protocols = x.XInternAtom(display, b"WM_PROTOCOLS", 0)
delete = x.XInternAtom(display, b"WM_DELETE_WINDOW", 0)

class ClientMessage(ctypes.Structure):
    _fields_ = [("type", ctypes.c_int), ("serial", ctypes.c_ulong), ("send_event", ctypes.c_int),
                ("display", ctypes.c_void_p), ("window", ctypes.c_ulong), ("message_type", ctypes.c_ulong),
                ("format", ctypes.c_int), ("data", ctypes.c_long * 5)]

class Event(ctypes.Union):
    _fields_ = [("client", ClientMessage), ("pad", ctypes.c_long * 24)]

event = Event()
event.client.type = 33  # ClientMessage
event.client.window = window
event.client.message_type = protocols
event.client.format = 32
event.client.data[0] = delete
x.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
x.XSendEvent(display, window, 0, 0, ctypes.byref(event))
x.XFlush(display)
print("close requested")
