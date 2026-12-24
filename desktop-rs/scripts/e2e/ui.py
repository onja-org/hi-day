"""Drive the hiday Slint window over AT-SPI.  usage: ui.py PID dump|click NAME|text"""
import sys, time, gi
gi.require_version('Atspi', '2.0')
from gi.repository import Atspi

def role(n):
    """The role's name, with newer AT-SPI's "button" read as the older
    "push button" the scripts grep for."""
    r = n.get_role_name()
    return "push button" if r == "button" else r

def app_for(pid):
    import os
    try:
        os.kill(pid, 0)
    except OSError:
        sys.exit(f"process {pid} is not running")
    desktop = Atspi.get_desktop(0)
    for _ in range(50):
        for i in range(desktop.get_child_count()):
            a = desktop.get_child_at_index(i)
            try:
                if a and a.get_process_id() == pid:
                    return a
            except Exception:
                pass
        time.sleep(0.2)
    sys.exit(f"no AT-SPI app for pid {pid}")

def walk(node, depth=0):
    yield node, depth
    for i in range(node.get_child_count()):
        c = node.get_child_at_index(i)
        if c:
            yield from walk(c, depth + 1)

def main():
    pid, cmd = int(sys.argv[1]), sys.argv[2]
    app = app_for(pid)
    if cmd == "dump":
        for n, d in walk(app):
            name = n.get_name() or ""
            kind = role(n)
            states = n.get_state_set()
            extra = " [selected]" if states.contains(Atspi.StateType.SELECTED) else ""
            extra += " [disabled]" if not states.contains(Atspi.StateType.ENABLED) and kind == "push button" else ""
            if name or kind in ("frame", "window", "list", "list item", "push button"):
                print("  " * d + f"{kind}: {name!r}{extra}")
    elif cmd in ("click", "click-prefix"):
        target = sys.argv[3]
        matches = (lambda name: name.startswith(target)) if cmd == "click-prefix" else (lambda name: name == target)
        # The last match: dialogs are drawn over the window and come later in
        # the tree, so it's the one a person would see and press (the
        # reminder's "Start timer" over the timer's, the task panel's "Close"
        # over the title bar's).
        hits = [n for n, _ in walk(app)
                if matches(n.get_name() or "") and role(n) in ("push button", "list item", "check box")
                and (n.get_action_iface() and n.get_action_iface().get_n_actions() > 0)]
        if not hits:
            sys.exit(f"no clickable {target!r}")
        hits[-1].get_action_iface().do_action(0)
        print(f"clicked {target!r}")
    elif cmd == "type":
        target, text = sys.argv[3], sys.argv[4]
        for n, _ in walk(app):
            if n.get_name() == target:
                editable = n.get_editable_text_iface()
                if editable and editable.set_text_contents(text):
                    print(f"typed into {target!r}")
                    return
        sys.exit(f"no editable {target!r}")
    elif cmd == "texts":
        print([n.get_name() for n, _ in walk(app) if role(n) in ("label", "text", "static") and n.get_name()])

main()
