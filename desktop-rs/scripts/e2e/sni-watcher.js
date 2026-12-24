// A bare StatusNotifierWatcher for wayland-surface.sh's private bus: it
// takes registrations and says a host is there, so the app's tray comes
// up (and its close goes to the tray). The items it saw are written, one
// bus name per line, to the file given as the first argument.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const [itemsFile] = ARGV;
const xml = `<node><interface name="org.kde.StatusNotifierWatcher">
  <method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method>
  <method name="RegisterStatusNotifierHost"><arg type="s" direction="in"/></method>
  <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
  <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
  <property name="ProtocolVersion" type="i" access="read"/>
  <signal name="StatusNotifierItemRegistered"><arg type="s"/></signal>
</interface></node>`;
const items = [];
const watcher = Gio.DBusExportedObject.wrapJSObject(xml, {
    RegisterStatusNotifierItem(service) {
        items.push(service);
        GLib.file_set_contents(itemsFile, items.join('\n') + '\n');
    },
    RegisterStatusNotifierHost() {},
    get RegisteredStatusNotifierItems() { return items; },
    get IsStatusNotifierHostRegistered() { return true; },
    get ProtocolVersion() { return 0; },
});
watcher.export(Gio.DBus.session, '/StatusNotifierWatcher');
Gio.DBus.session.own_name('org.kde.StatusNotifierWatcher', Gio.BusNameOwnerFlags.NONE, null, null);
new GLib.MainLoop(null, false).run();
