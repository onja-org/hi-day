"""Reads and clicks the tray menu of the hiday process <pid> over D-Bus
(com.canonical.dbusmenu), as a desktop panel does.
  traymenu.py <pid> dump          labels, one per line ("-" for separators)
  traymenu.py <pid> click <label> the first item with that label"""
import sys
from gi.repository import Gio, GLib

pid, cmd = int(sys.argv[1]), sys.argv[2]
bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
def call(dest, path, iface, method, args=None, reply=None):
    return bus.call_sync(dest, path, iface, method, args, GLib.VariantType(reply) if reply else None, Gio.DBusCallFlags.NONE, 5000, None)
names = call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ListNames", None, "(as)").unpack()[0]
item = next((n for n in names if n.startswith(f"org.kde.StatusNotifierItem-{pid}-")), None)
if not item:
    sys.exit("no tray item for that process")
menu_path = call(item, "/StatusNotifierItem", "org.freedesktop.DBus.Properties", "Get",
                 GLib.Variant("(ss)", ("org.kde.StatusNotifierItem", "Menu")), "(v)").unpack()[0]
layout = call(item, menu_path, "com.canonical.dbusmenu", "GetLayout", GLib.Variant("(iias)", (0, -1, [])), "(u(ia{sv}av))").unpack()[1]
def flatten(node, depth=0):
    ident, props, children = node
    for child in children:
        cid, cprops, _ = child
        yield cid, cprops, depth
        yield from flatten(child, depth + 1)
items = list(flatten(layout))
if cmd == "dump":
    for ident, props, depth in items:
        label = "-" if props.get("type") == "separator" else props.get("label", "")
        extra = " [disabled]" if props.get("enabled") is False else ""
        extra += " [x]" if props.get("toggle-state") == 1 else ""
        print("  " * depth + label + extra)
elif cmd == "click":
    target = sys.argv[3]
    ident = next((i for i, p, _ in items if p.get("label") == target), None)
    if ident is None:
        sys.exit(f"no menu item {target!r}")
    call(item, menu_path, "com.canonical.dbusmenu", "Event", GLib.Variant("(isvu)", (ident, "clicked", GLib.Variant("s", ""), 0)))
    print(f"clicked {target!r}")
