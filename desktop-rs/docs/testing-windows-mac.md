# Testing the Rust agent on Windows and macOS

Windows is cross-compiled from Linux and hasn't run on a real machine: under Wine it has started, paired, tracked a timer, sampled the window in front, taken screenshots and signed out, but Wine isn't Windows. macOS is built on a Mac (type-checked on Linux). On 2026-12-23 pairing, the timer, idle, offline replay, crash recovery and the tray ran on a real Mac. Screenshots, window titles, websites, real sleep and shutdown, and launch at login haven't yet.

The preview installs beside the Electron app, with its own name, data folder and login entry. **Quit the Electron app while testing**, or both will track you.

## Server

The preview never defaults to production. On the login screen, open **Self-hosted? Change server** and enter the test server's address before signing in.

## Getting the builds

- **Windows**, from Linux: run `packaging/build-windows.sh`. It produces `target/dist/hiday-rs-win-x64-setup.exe` (a per-user installer that needs no admin) and `hiday-rs-win-x64.zip` (the same files, to unzip and run).
- **macOS**, on the Mac: run `packaging/build-mac.sh` (the header lists what it needs). It produces `target/dist/Hi Day (Rust preview).app`, plus a `.zip` and a `.dmg`. It isn't notarised, so open it the first time with right-click → **Open**.

## Logs

The log is the first thing to attach to any problem:

- **Windows:** `%APPDATA%\hiday\hiday\config\logs\hiday.log`
- **macOS:** `~/Library/Application Support/io.hiday.hiday/logs/hiday.log`

A debug build keeps its own folder, `hiday-dev` in place of the last `hiday`.

Set `HIDAY_DEBUG_FOCUS=1`, `HIDAY_DEBUG_URL=1` or `HIDAY_DEBUG_SCREENSHOTS=1` to log more detail.

## Windows checklist

- [ ] **Install and uninstall.**
  - The installer runs without asking for admin. Hi Day opens afterwards, and "Hi Day (Rust preview)" is in the Start menu.
  - Uninstalling from Settings → Apps removes it.
  - Electron's Hi Day keeps working throughout.
- [ ] **Window.** It looks like Electron's at 100% and 150% display scaling, with the same fonts. Like Electron's it's frameless: dragging the yellow title bar moves it, its – minimises to the taskbar and its × asks "Quit Hi Day?". The compact bar and the square can be dragged too, and the square's corners show the desktop behind them.
- [ ] **Sign-in and timer.** Signing in pairs the device. On the web, check that the device shows as Windows with the right version.
- [ ] **Tray.**
  - Left-clicking the icon opens the window.
  - The right-click menu works: start/stop, recent projects, Preferences, Quit Hi Day.
  - The icon changes while tracking.
- [ ] **Toasts.** They read "Hi Day", not PowerShell. Clicking one opens the window.
- [ ] **Coming forward.** With another window in front and nobody at the machine for a minute, a prompt (the idle question, a limit stop) brings Hi Day to the front and flashes its taskbar button until it's looked at. With someone typing elsewhere, only a toast appears.
- [ ] **Taskbar icon.** It carries the recording dot while the timer runs, and still does after the window is hidden and reopened.
- [ ] **Keystroke and click counts.** With Record activity on, the web shows counts rather than "not available". A held key counts once.
- [ ] **`hiday://` links.** On a machine **without** Electron, the web's "Open desktop app" opens the window. On one **with** it, the link still opens Electron. Uninstalling the preview never breaks Electron's link.
- [ ] **Apps.** Check the app names the web shows for Chrome, File Explorer and a Store app (Calculator). Chrome should read "Google Chrome", as Electron reports it.
- [ ] **Websites.** Chrome and Edge address bars are recorded, and Firefox's too. Typing in the address bar records nothing.
- [ ] **Screenshots.**
  - On one monitor, and on two: it should be the primary one.
  - At 150% scaling the image is full resolution.
- [ ] **Idle.** Leave the machine alone past the idle limit and the "You were away" prompt appears.
- [ ] **Lock.** Win+L pauses website time, and unlocking resumes it.
- [ ] **Sleep and wake.** With the timer running, sleep stops nothing. After a sleep shorter than the idle limit the same entry carries on (no new entry on the web). After a longer one the entry ends where input stopped and Hi Day asks.
- [ ] **Shutdown, restart and sign-out with the timer running.** The entry ends at that moment, not hours later.
- [ ] **Second launch.** Opening Hi Day again while it runs brings up the running window and doesn't start a second copy.
- [ ] **Launch at login.** Turn it on in tray → Preferences, sign out of Windows and back in, and Hi Day starts. Turn it off and it doesn't.
- [ ] **Offline.** Unplug the network, start and stop the timer, then reconnect. Everything arrives with the right times.

## macOS checklist

- [ ] **Opening.** Right-click → Open launches it. The Dock icon and the menu-bar (tray) icon both appear.
- [ ] **Window.** It looks like Electron's, with no traffic lights (it's frameless, as Electron's is): the yellow title bar drags it, – minimises it to the Dock, and × asks "Quit Hi Day?". The square's corners show the desktop behind them.
- [ ] **Menu bar.** ⌘Q goes through Hi Day's quit: the timer is paused, and "Closing…" appears while anything is still uploading. Copy and paste work in the server field.
- [ ] **Sign-in and timer.** On the web, the device shows as macOS with the Darwin version (for example 23.x).
- [ ] **Screen Recording banner.**
  - It shows while tracking is on and access is missing.
  - **Grant Access** opens the system prompt.
  - After allowing access and reopening Hi Day, the banner is gone and window titles appear on the web.
  - Without access, app names still arrive, and titles are marked as withheld.
- [ ] **Keystroke and click counts.** With Record activity on, a banner asks for Accessibility. **Grant Access** puts Hi Day in the list. Once switched on, counts appear from the next activity period, without a restart.
- [ ] **Dock icon.** It shows "●" while the timer runs, and clicking it brings back a hidden window. It bounces once when a prompt needs an answer and nobody has touched the machine for a minute.
- [ ] **`hiday://` links.** As on Windows: they open the preview only where Electron isn't installed.
- [ ] **Screenshots.** They arrive after access is granted, at full Retina resolution, and none are taken without access.
- [ ] **Websites.**
  - Chrome: macOS asks once to let Hi Day control Chrome. Allow it and URLs arrive.
  - Safari works the same way.
  - Firefox: the Accessibility banner shows. Allow access in System Settings and Firefox URLs arrive.
- [ ] **Notifications.** macOS asks once whether to allow them, and "Not tracking time" reminders then appear. The very first one may not show while that question is still open. Clicking one opens the window.
- [ ] **Idle.** The "You were away" prompt appears after the idle limit.
- [ ] **Lock.** Ctrl+⌘+Q pauses website time.
- [ ] **Sleep.** Closing the lid with the timer running stops nothing. Opening it soon carries the same entry on; after longer than the idle limit the entry ends where input stopped, and Hi Day asks.
- [ ] **Shutdown with the timer running.** The entry ends at shutdown.
- [ ] **Quitting from outside, with the timer running.** Dock → right-click → Quit, and Activity Monitor → Quit: the entry ends at that moment.
- [ ] **Second launch.** Opening the app again while it runs shows the window.
- [ ] **Launch at login.** Turn it on in Preferences, then log out and back in, and Hi Day starts.

## Known gaps, not bugs

- **Windows website reader.** It is still Electron's `win-resolver.exe`, a 154 MB self-contained .NET program, against 15 MB for `hiday.exe`. Porting it to Rust is the next Windows step, once its UI Automation reading can be checked against a real Chrome and Edge.
- **Windows reinstall while running.** The installer closes a running copy by force, so a running timer is ended by crash recovery at the next start rather than paused cleanly.
- **Updates.** There are none on either platform yet (as on Linux, the updater has no channel or key). The tray's "Check for updates…" says so.
