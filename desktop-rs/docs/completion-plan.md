# Rust agent: what's left, and the plan to finish it

`parity.md` tracks Electron *changes* from its first sync point on, so anything Electron had before that was never checked (the `hiday://` link was missed that way). On 2026-12-23 the whole Electron app was audited feature by feature against the Rust one, by surface:
- timer, idle and offline;
- capture and permissions;
- UI, tray and wording;
- install, update, packaging and switching over.

The audit covered every Electron module, IPC handler, element id, endpoint, data file and packaging setting.

Everything in group 0 was re-checked in the code, and so were the items marked ✓ elsewhere. The rest come from the audit's reading of the code. Treat them as likely, and confirm each one when work on it starts.

Sizes: **XS** under an hour · **S** half a day · **M** one to two days · **L** three days or more.

## 0. Fix first: wrong data or privacy — done

These were bugs in what Rust already did, not missing features. All fixed on 2026-12-23. `scripts/e2e/group0.sh` proves 0.1–0.5 against a local backend. `drain`, `recovery`, `signout-warning`, `offline-idle` and `url-capture` were rerun as regressions. Unit tests cover 0.1, 0.2, 0.4 (the cache, not the `status()` branch below), 0.7 and 0.9. 0.3 and 0.5 are proven by e2e only. 0.6 and 0.8 were checked by reading the code and compiling. Not yet proven: 0.7 on a real Windows or Mac (built and unit-tested there only), and 0.8 against a real accessibility error.

| # | Was | Now |
|---|---|---|
| 0.1 | Window titles were queued and sent when the org had "Window titles" off. The server dropped them on arrival. | Blanked before they're queued, as Electron does. Why one is missing still goes. e2e: titles on gave 3 of 3 queued samples a title; titles off, 0 of 2. |
| 0.2 | A remote sign-out (401) cleared only the session. The offline cache, `last-stop.json` and the idle hold were left for the next person on the machine (the device id is shared), and unsent captures and website history stayed on disk. | Both kinds of sign-out now forget the session's cache, last stop and idle hold (`Tracker::forget_session`). They also delete every capture still unsent (screenshots, activity, app events) and every website session, sent or not (`Agent::discard_captures`, Electron's `discardEndedSessionCaptures`). The queue refuses anything a capture thread tries to add afterwards. A sign-out here uploads what it can first. Queued timer changes stay, because they're hours. When the agent starts, website sessions that aren't the new person's are deleted too, even with website tracking off. e2e: after the device is revoked, the login screen shows, the cache is gone, and no website sessions are left. A 401 from URL sync isn't acted on itself: the status refresh meets the same 401 within 30 s and signs out. |
| 0.3 | Cached capture settings weren't applied after a relaunch, so the Wayland screenshot banner and a mobile-only block didn't come back. | They're applied once when the agent starts (`SettingsSource::Cached`), as Electron's gate is primed. A cached block shows again without recording a second stop or alerting. e2e: the notice and the banner both reappear on relaunch, and `last-stop.json` isn't rewritten. |
| 0.4 | Work finished offline dropped out of today's total. | Every queued stop path (stop, switch, quit, sleep) adds the stretch to the cached day totals (`add_worked_offline`, Electron's `addWorkedSeconds`). Cached totals stand while timer changes are queued (that branch of `status()` has no test), and a stop backdated to an earlier day leaves today's alone. e2e: 5:38 holds through an offline refresh, an offline relaunch and the replay. |
| 0.5 | URL capture stayed off after a cancelled sign-out, and the open website session wasn't uploaded at quit. | The URL thread compares the capture's own timer state each second, so it recovers after a sign-out's upload. Stopping the agent closes the open session at once and leaves the capture for the quit drain. e2e: website readings resume after "Stay signed in", and quit leaves 0 unsent. URL capture now reads idle as the timer does (`idle_seconds`), so the same test hook drives both. |
| 0.6 | Crash-recovery thresholds were read from the environment in release builds. | They're developer overrides (`dev_env`). |
| 0.7 | Unreadable browser windows were labelled `atspi` on every OS. | `apple-events` on macOS, `uia` on Windows. |
| 0.8 | The address bar's focus check failed open on an error. | It fails closed (`[atspi-error]`), as in Electron. |
| 0.9 | Keep or Assign after idle didn't remember the project, and a sleep with no idle policy cached recorded no stop. | Both fixed, with unit tests. |

## 1. Finish here: provable on Linux

### 1A. Getting noticed

| # | Item | Size | Depends on | Proven by |
|---|---|---|---|---|
| 1.1 ✓ | **Done 2026-12-23** (X11; Wayland for what the person clicks). The window comes forward. `show_window` raises 150 ms after the map (winit drops a focus request for a window still mapping): an always-on-top pass, then the focus request. A prompt that came forward without getting focus asks for attention (the urgency hint on X11), cleared on focus. Only prompts ask for attention (`get_attention`, the alert reminder), not the tray or a notification click. Before, a covered or minimised window stayed where it was (`surface.sh` A, B on the previous build). **On Wayland** winit's `focus_window` does nothing, and a window comes forward only with an activation token from something the person did. A notification click's token (the server's `ActivationToken` signal), a tray click's (ksni), and a second launch's (`XDG_ACTIVATION_TOKEN`, passed over the instance socket) are handed to the compositor for the existing window (`xdg_activation_v1.activate`, `app/src/wayland.rs`: winit 0.30 only takes a token when it creates a window). A prompt nobody clicked has no token, so on Wayland it stays where it is and its notification is the way back; attention isn't requested either, since GNOME would show it as a second "Hi Day is ready" notification. | M | — | `surface.sh` A–F on Xvfb with openbox; `wayland-surface.sh` A, B, D–F in a headless GNOME Shell 50, the tray through a stand-in watcher (the previous build stays covered). Not proven on a real Wayland desktop (whether its panel sends the tray a token), KDE, or under GNOME's mutter on X11 |
| 1.2 | **Done 2026-12-23:** the banner saying why the window came forward, for screenshots switched on (the update notice has its own banner, so it isn't repeated). Opening from the tray or a second launch, from hidden, settles a waiting idle hold and re-reads the day (`reopen_window`): an hour added on the web shows 0.24 s after reopening. Settling a waiting idle hold on reopen isn't tested end to end. | S | 1.1 | `surface.sh` F, G |
| 1.3 | **Done 2026-12-23 on Linux:** three notification kinds as Electron's (attention, the not-tracking reminder, the timer's own line); each closes its last one before showing the next. All over one session-bus connection of our own (`core/src/notifications.rs`, not notify-rust): GNOME's relay sends a notification's signals only to the connection that showed it, and refuses a close from any other, so the first cut's close (a different connection) was silently refused there and the notifications stacked. The reminder's is withdrawn once an alert-style reminder has raised the window and it's focused after a 5 s dwell, or when a mobile-only block lifts (that path is unproven end to end). macOS and Windows replace and withdraw by name too (code). | S | — | `surface.sh` H, I on Linux (the close going out); `wayland-surface.sh` C (one left in GNOME's message tray; two on the first cut); Windows in 2.5 |

### 1B. Prompts and dialogs

| # | Item | Size | Proven by |
|---|---|---|---|
| 1.4 ✓ | **Done 2026-12-23**, checked live on macOS. With Projects off it says "while your timer was running" and offers no Assign. **Idle prompt explanation:** "No keyboard or mouse activity while tracking **X**…", plus the sleep variant. `idle-project` is set but never shown. Also Electron's offline error inside the prompt ("Your idle time is safe — try again in a moment."). | XS | e2e (`offline-idle.sh` A, C) |
| 1.5 ✓ | **Done**: checked live on macOS. **"Timer could not be started" dialog** for 403 refusals (limit, tracking off today, app not allowed). Now red text that the next refresh wipes. | S | e2e (`limit.sh`) |
| 1.6 | **Done**: shown when the server's refusal carries `runningEntry`, as in Electron. The server allows a web timer beside a device's, so it means one already open for this device. UI-tested; not yet met live. **"Stop the other timer and start this one"** when a start is refused because a timer runs elsewhere. | S | e2e with a web-started timer |
| 1.7 | **Done 2026-12-23**: checked against the local backend, whose answer it matches. A stop answered "no timer is currently running" resyncs quietly instead of showing an error. | XS | unit + e2e |
| 1.8 ✓ | **Done**: the card has Cancel focused. **Tray "Sign out…" asks first**, with Electron's text, which depends on whether the timer is running. | S | `tray.sh` |
| 1.9 | **Done**: UI-tested in all three views. Mobile-only (allowed apps): disable play, compact play and the project rows, and show the neutral notice instead of red error text. | S | e2e with `mobile_only` |
| 1.10 | **Done 2026-12-23**: a start from elsewhere took the question down live. The "not counted" line has a unit test only. Hide the reminder when tracking starts by any route. When a start answers a waiting idle hold, clear the hold and say "Timer started — the N min idle before it was not counted". | S | `reminders.sh`, `offline-idle.sh` |
| 1.11 | **Done 2026-12-23**: the card was checked live in the full window. Not from compact, nor the notification fallback. Show the auto-start card in full view (it draws inside the 72 px bar now). Fall back to a notification when a dialog is already open. | XS | `poweron.sh` from compact |
| 1.12 | **Done 2026-12-23**, checked live: once per stretch, only while the window has the focus, gone once uploaded. "Waiting to upload" dialog, once per episode, alongside the banner. | S | `reminders.sh` |
| 1.13 | **Done 2026-12-23**, checked live when Projects were switched on. With Projects off there is none. First-project fallback: with no last project, preselect the first one, show its clock and let the task line open. | S | e2e fresh sign-in |
| 1.14 | **Done 2026-12-23**. The panel was checked live; "No tasks found." was not. Task panel: "No tasks found.", description and dates together, search focused on open. | XS | `tasks.sh` |
| 1.15 | **Done**: `app/src/ui_tests.rs`. Tab stays inside an open dialog. Keyboard: Escape and backdrop click close the close prompt; each dialog's main button gets focus; buttons reachable with Tab, Enter and Space. | M | AT-SPI e2e |
| 1.16 | **Done 2026-12-23**, checked live on one display on macOS; unit tests for several. No effect on Wayland, where a window can't place itself. Window placement: centre prompts, keep them on the display, and remember where the compact bar was. | M | `views.sh` |
| 1.17 | **Done 2026-12-23**, except hover tooltips: accepted as absent (the buttons have accessible names). Wording: align the strings that differ (sign-in expiry, signed-out text, Wayland screenshot banner, update labels, "Quit Hi Day"). Use the locale's time format, and add "on <weekday>" to a sleep stop from an earlier day. Hover tooltips (close, compact, mini, expand): Slint has none built in, so either draw them or accept their absence. | S | snapshot tests of the strings |

### 1C. Timer and sync

| # | Item | Size | Proven by |
|---|---|---|---|
| 1.18 | **Done**: 15 s. Status and replay every 15 s (now 30 s). Notice a Projects on/off switch quickly. | S | `views.sh`/`tasks.sh` timings |
| 1.19 | **Done 2026-12-23**: unit tests across midnight. Running clock uses the server's `workedSeconds` and only today's share of the entry. Sum the day's entries when `/totals` fails. Take the server clock offset from every `/current`. | M | unit tests across midnight |
| 1.20 | **Done 2026-12-23**, checked live with Projects off: a first launch offline spent nothing, and the timer started once the server answered. A first-ever launch offline shouldn't spend the day's auto-start on "No projects". | XS | unit |
| 1.36 | **Done 2026-12-23** (code). Not clicked live. Tray "Recent projects": open the window and send the start notification, as Electron does (it starts silently now). | XS | `tray.sh` |
| 1.21 | **Done 2026-12-23**. Timer log: `app-stop`, `stopped-after-sleep`, repeat-signal lines, and every auto-start decision. | XS | unit |

### 1D. Capture

| # | Item | Size | Proven by |
|---|---|---|---|
| 1.22 | **Done 2026-12-23** (code). Needs a Wayland session to prove. Re-check the Wayland screen-access banner every 15 s. After three rejected tokens it should ask again. | XS | e2e |
| 1.23 | **Done 2026-12-23**: unit-tested; not run against a real refusal. The Devices page names the real AT-SPI cause (listener dropped vs not running). | S | container test, as for f088a0ca |
| 1.24 | **Done 2026-12-23**: the timeout has a unit test; `x11_connection_loss…` still to run on Linux, and a stopped X server hasn't been tried. A timeout on X11 requests, so a hung X server can't stall sampling. | S | Xvfb test (SIGSTOP the server) |
| 1.25 | **Done 2026-12-23**: `psl` did refuse a bare `github.io` or `vercel.app`, which `tldts` takes; now both do. Small items: a screenshot interval change restarts the cadence; show every browser-restart warning; dedupe blind browser names; report URL health on Windows when `win-resolver.exe` is missing; the tray shows "not tracking" while paused; check that `psl` treats private suffixes (e.g. `github.io`) as `tldts` does. | S | unit |
| 1.34 | **Done** (code): `ext-idle-notify-v1` (`core/src/wayland.rs`), asked before XWayland. Needs a KDE session to prove. **Idle detection on non-GNOME Wayland** (KDE and others): Rust falls back to XWayland's idle, which may miss native Wayland input, or to none, which turns idle handling off. Use the `ext-idle-notify` protocol or the desktop's own interface. | M | needs a KDE session |
| 1.26 | **Done** (code): from `wl_output`, looked at every 15 s. Needs a KDE session to prove. **Screen-setup key outside GNOME** (KDE and others): names and sizes, as Electron falls back to. | M | unit; needs a KDE session to prove fully |

### 1E. Install, startup and updates

| # | Item | Size | Proven by |
|---|---|---|---|
| 1.27 ✓ | **Done** (code): claimed by an install only where Electron isn't (`core/src/links.rs`). On Linux the .deb writes a per-user entry too, since a package's `MimeType` couldn't step aside. Not yet opened from a browser on any system. **`hiday://`:** `.deb` `MimeType`, the AppImage's own handler entry, the Windows `HKCU\Software\Classes\hiday` key, macOS `CFBundleURLTypes`, and `open-url`. Opening a link raises the window. The web's "Open desktop app" needs it. **Registering it takes the link away from an installed Electron app**, so in the preview claim it only when Electron isn't installed, and take it over at switchover (5.4). | M | in a container, not on a machine that runs Electron (`xdg-open hiday://open`); Windows/macOS in 2.x |
| 1.28 | **Done 2026-12-23** (code). Remember the web app's address at pairing (from `approvalUrl`), not only from the first settings poll. | XS | unit |
| 1.29 ✓ | **Done 2026-12-23** (code): `hiday-rs`, matching the menu entry's name. Not yet seen in a dock. Set the window's app id / WM_CLASS to match `StartupWMClass`, so the dock shows the right icon and "Pin" works. | XS | `xprop`, GNOME dock |
| 1.30 ✓ | **Done 2026-12-23** (code): `packaging/linux/postrm`, run against made-up homes. It leaves the launchers where Electron is installed. The .deb hasn't been built or installed since. `.deb` `postrm` removes the browser launcher overrides (Electron's `afterRemove.sh`). Both apps write the same marker, so Rust needs its own marker (or must skip removal while the `hiday` package is installed), or removing one deletes the other's overrides. Add a `/usr/bin` link. Check the dependencies cover the libraries winit loads at run time (xkbcommon, X11 cursor, Wayland). | S | in a container: install, remove, check `~/.local/share/applications` |
| 1.31 ✓ | **Done 2026-12-23**: both halves of the release build say 12.0. macOS minimum 12.0 (now 11.0; Big Sur was dropped on 2026-12-03). | XS | `Info.plist` |
| 1.32 | **Done 2026-12-23**: `hiday-dev`. Development builds use their own data folder and lock, as Electron's "(dev)" does. | S | run both |
| 1.37 | **Release work:** restore the production server as the installed builds' default, once decision 4.1 is made. Add a release script per OS (tag, build, sign, verify, upload) and the feed, after 4.2. | M | a dry run to a draft release |
| 1.33 | **Done**, except the GitHub fallback: the preview must not offer Electron's releases, so a check says updates aren't set up until 4.x picks a channel. **Update UI:** a dismiss button and a "Downloading version X (N%)" state; Electron's labels; tray "Check for updates…" with its dialogs; the GitHub latest-release fallback for installs that can't update themselves (also the manual-download fallback for a failed download). | M | `update.sh` |

## 2. Can be written here, but needs a real machine to prove

| # | Item | Size | Depends on |
|---|---|---|---|
| 2.1 ✓ | **Windows updater:** download the signed installer from the feed and run it silently on quit or Restart. The module is Unix-only now. | L | decision 4.2 |
| 2.2 ✓ | **macOS updater:** download the zip, verify it, replace the bundle and relaunch. `installation()` treats `/Applications` as development now. | L | decisions 4.2, 4.3 |
| 2.3 | **Done** (code): compiles for Windows, not yet run there. **Input counts on Windows** (low-level keyboard and mouse hooks). | M | — |
| 2.4 | **Done**: Accessibility, as Electron asks (decision 4.5). **Input counts on macOS** (`CGEventTap`), with its Accessibility or Input Monitoring banner (Electron's `INPUT_COUNTS_COPY`). | M | decision 4.5 |
| 2.5 ✓ | **Done** (code) except pinning above the taskbar. Compiles for Windows, not yet run there. Windows: notification click opens the window; taskbar flash and overlay icon while tracking; pin above the taskbar. | M | 1.1, 1.3 |
| 2.6 | **Done** (code). macOS: Dock click reopens the window (`activate`); Dock badge while tracking; bounce for attention; notification click handler. | M | 1.1 |
| 2.8 | macOS: signing with the Developer ID and notarizing in `build-mac.sh` (the `hiday-notary` profile exists), and an uptime fallback when `kern.bootsessionuuid` can't be read (auto-start's boot identity). | M | decision 4.3 |
| 2.7 | **Done 2026-12-23**: both cards checked live. Granting wasn't. Firefox is found by its bundle id. macOS banners: ask for Screen Recording only when titles or screenshots need it; show the Accessibility banner alongside; find Firefox through Spotlight, not two paths. | S | — |

## 3. Needs hardware from the start

- A full Windows and macOS test pass (`testing-windows-mac.md`). Nothing has run on either yet; Windows only under Wine, macOS only type-checked.
- A real Ubuntu 20.04 session (abstract accessibility bus), a real X11 session for input counts, and Wayland grant → lid close → silent capture.
- Optional: the Windows URL reader in Rust. Electron's .NET side-car is shipped beside the app and works, so this isn't needed to finish.

## 4. Decisions needed

| # | Decision | Why it blocks |
|---|---|---|
| 4.1 | **When installed builds talk to production.** Every Rust build defaults to `localhost:3001`. That was set because the spike had no capture; it now has. | An installed copy reaches no real server. |
| 4.2 | **Where builds are hosted, the update feed format, and the signing key.** Rust has its own feed (`latest-linux.json` + minisign). Handing over from Electron needs electron-updater's `latest*.yml`. | No updates on any OS until set; it also decides 5.2. |
| 4.3 | **macOS signing and bundle id.** The Developer ID and notary profile exist for Electron. Keeping `io.hiday.app` (rather than `io.hiday.app.rs`) lets Squirrel hand over and keeps permissions. | Gatekeeper blocks the ad-hoc build; permissions reset with every build. |
| 4.4 | Slint licence. | Required to ship. |
| 4.5 | macOS input counts: ask for another permission or not. | 2.4 |
| 4.6 | At switchover: launch at login and timer auto-start on by default, as in Electron (both opt-in in the preview). | Behaviour change for everyone. |
| 4.7 | ~~Unsent captures at sign-out.~~ **Decided 2026-12-23: deleted, as Electron does**, on both kinds of sign-out (see 0.2). | — |
| 4.9 | **Hand over the session from the last Electron release**, so people don't pair again (5.6). | Without it, everyone signs in again at switchover. |
| 4.8 | Names: package `hiday` vs `hiday-rs`, artifact names (the landing page links `hiday-*`), and dropping "(Rust preview)". | Download links and replacing Electron. |

## 5. Switching people over from Electron

Today nothing carries over and both apps can run side by side, tracking twice.

| # | Item | Size | Depends on |
|---|---|---|---|
| 5.1 | **Take over Electron's identity**, so the Rust app replaces Electron instead of installing beside it: app id `io.hiday.app` and AUMID; the package name `hiday` (or `Replaces`/`Conflicts: hiday`); Electron's install location and uninstall entry on Windows. | M | 4.3, 4.8 |
| 5.2 | **Delivery:** a last Electron release whose feed points at the Rust build, with a version above Electron's (now 0.4.7, Rust 0.0.1). AppImage: replace the file. `.deb`: the replacing package. Windows: an installer that removes Electron. macOS: the same Team ID and bundle id. Without it, Windows Electron would re-run the Rust installer every 4 h. | L | 4.2, 5.1 |
| 5.3 | **Migrate data on first run** from Electron's folder (`~/.config/Hi Day`, `%APPDATA%\Hi Day`, `~/Library/Application Support/Hi Day`): `device-fingerprint.txt`, so the backend keeps the same device; `setup-state.json` (server address, close choice, pinning, Wayland grants and tokens, `lastTimerRunDay` so auto-start doesn't fire mid-day); `url-sessions.sqlite`; a plain `offline-queue.db`, mapping its `owner` column to Rust's owner tag. Rust can't read `session.dat` or a sealed timer queue itself, because they're encrypted with Electron's `safeStorage`. Without 5.6, everyone pairs again. | M | — |
| 5.6 | **Handover from the last Electron release:** Electron can decrypt its own session and queue. Before it hands over, it writes the device token where Rust reads it (the OS keyring under Rust's service and account) and the queue as the plain `pending-timer-ops.json`, which Rust already adopts. People who skip that release fall back to 5.3, so Rust must still work without it. | M | 4.9, 5.2 |
| 5.7 | At switchover, turn launch at login and timer auto-start on by default (decision 4.6). | XS | 4.6 |
| 5.4 | **No double tracking:** on first run, remove Electron's login entries (Linux autostart, Windows Run value, macOS login item); take over `hiday://`; if Electron is still running, ask to quit it. The two `.deb` uninstall scripts share a browser-override marker, so removing either deletes the other's overrides. | S | 5.1 |

## Organisations without Projects

Projects can be off for an organisation or for one person. Checked on 2026-12-23 against a local backend, and in the window on macOS:
- Nothing on screen names, offers or asks for a project or a task, and the clock is the day's total.
- The server refuses a start or a switch that names one. Anything that still does (hours queued offline before they went off, an idle answer, a midnight split) is sent again without it, same time and same operation id, so no hours are lost.
- Going on or off mid-session closes what no longer applies. An idle stretch tracked with no project resumes on the preselected one, since the server then wants one.
- Until the server has answered once, the app says neither: play asks first, and auto-start waits.

## Accepted differences

These came up in the audit. They're kept as they are unless someone objects:
- **On SIGTERM (logout or shutdown)**, Rust shows the quit window and drains uploads for up to 5 s. Electron leaves at once. Systemd gives far longer than 5 s, and the drain sends what would otherwise wait.
- **No hover tooltips**: Slint has none built in (1.17).
- **No dark theme** in either app.
- **The person's own stop uses `/stop` naming the entry**, not `/pause`, so it can't end a different entry.

## Order

1. ~~**Group 0**~~, done 2026-12-23.
2. ~~**1.1–1.3** and **1.27** `hiday://`~~, done 2026-12-23; on Wayland a click raises the window, a prompt alone can't (1.1).
3. **1B, 1C and 1D.** Most items are independent.
4. **1E**, then **group 2**, as decisions 4.2–4.5 land.
5. **Group 5**, once the identity and feed decisions are made, ending with a real-machine pass (**group 3**) before anyone is moved over.
