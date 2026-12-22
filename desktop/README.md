# Hi Day Desktop

> **Renamed from "Workforce Monitor".** The app ID (`io.hiday.app`), Linux
> package/executable (`hiday`) and installer names (`hiday-*`) all changed
> with it, so the OS treats Hi Day as a _new_ app: an existing Workforce
> Monitor install stays alongside it until uninstalled, users sign in and
> pair the device again, and macOS asks for its permissions again. Browser
> launcher overrides the old app wrote are still recognised (see
> `LEGACY_ACTIVATION_MARKERS` in `resolvers/linux/browser-activation.ts`).

The downloadable desktop agent. It handles login, device registration,
starting/stopping a timer against a Project (and optional Task) — or, for an
organisation that has Projects turned off, with no Project at all, as a single
play button and none of the Project list, search or Task picker (the agent
reads `GET /device/projects-setting` at setup and on every status poll) — idle
detection/handling, active window tracking (the foreground app's name and
window title, sampled every 5s), and — as of this pass — screenshot
capture (the primary display, captured at an org-configurable frequency
and uploaded straight to object storage). Both window tracking and
screenshot capture are gated by their own org-level on/off setting **and**
only run while a timer is actually running — Hubstaff-style, tracking
follows being clocked in, not merely being logged in. **Activity level
isn't built yet.** That's deliberate scope for this pass; see
`docs/TECH_DESIGN.md` for where the rest of activity capture is headed.

A packaged build is meant to stay running with no babysitting: it starts
itself at login on every platform (`src/main/auto-launch.ts` — native
`app.setLoginItemSettings` on Windows/macOS, an XDG Autostart `.desktop`
entry on Linux via `src/main/linux-autostart.ts`), updates itself silently
on Windows, macOS and Linux-AppImage (`src/main/auto-updater.ts`), and relaunches on its own if
the main process crashes, or just recreates its window if only the
renderer does (`src/main/crash-recovery.ts`) — either way the running timer
and any queued-but-unsent capture data survive, since neither ever lived
only in memory. See **Known limitations** below for the real edges of the
update/crash-recovery pieces (the first signed macOS release, and
native-segfault recovery).

Window tracking, screenshots, and activity sampling are never blocked on
consent (see `docs/adr/0015-...`, which supersedes the earlier hard-gate
design in `docs/adr/0014-...`): capture starts as soon as its org setting
is on and a timer is running, same as everything else. If the org has
published disclosure text, the agent shows it as a persistent,
non-blocking notice banner alongside the normal login/timer UI — there is
no separate consent screen, and no "decline" option, since nothing is
gated on the answer.

Samples are batched and uploaded to the backend (`POST /device/app-events`,
every 60s) via `AppEventUploader` — the web console's Activity → Apps tab
shows a "time spent per app" summary for today, aggregated from these. See
`docs/adr/0010-...` for the reporting pipeline, `docs/adr/0009-...` for the
original `get-windows` integration, and `docs/adr/0011-...` for the
migration to `@paymoapp/active-window` (which also fixed the macOS title
gap `0009` had deliberately accepted — the permission that actually gates
window titles is Screen Recording, not Accessibility), and `docs/adr/0016-...`
for GNOME's Wayland gap being closed via AT-SPI2 (`GnomeWindowFocusTracker`,
`desktop/src/main/gnome-window-focus-tracker.ts`) rather than the extension
`0009` had originally deferred this to.
On Linux the native addon is no longer used at all: every session reads X11
directly (`X11WindowTracker`), with AT-SPI covering Wayland-native windows —
the addon's Linux binary needs glibc 2.38, so on Ubuntu 22.04 an Xorg session
recorded no apps at all. The agent now reports on its heartbeat whether app
capture works (`ok` / `degraded` / `unavailable`, plus the session type), and
the web console's Devices page shows it — see `docs/adr/0026-...`.

Screenshots are captured via Electron's own `desktopCapturer`
(`ScreenshotSampler`, `desktop/src/main/screenshot-sampler.ts` — no
third-party package, unlike window tracking) at the org's configured
`screenshotFrequencySeconds`, then taken straight through to object
storage by `ScreenshotUploader`: request a presigned upload URL from the
backend, PUT the JPEG bytes directly to Wasabi, then record the resulting
storage key as metadata. The backend never sees the image bytes. See
`docs/adr/0012-...` for the full design.

**The app works with no connection** (`docs/adr/0025-...`). It keeps the
last answer the server gave to everything it needs — projects and tasks,
capture settings, the idle policy, the running entry, the day's totals —
in `offline-cache.json` beside the session file, and reads from it when
nothing can be reached. Play and stop work and are queued with the time
they were pressed; capture keeps running; the clock keeps the time
already tracked rather than resetting to zero. There is **no limit on how
long you may track offline**, deliberately — but capture stops after a
week out of touch, and says so, because an admin who switches screenshots
off is owed an upper bound on how long a machine that never heard them
keeps going. Logging in is the one thing that genuinely needs a
connection. See step 16 under **Running locally** for how to test it.

Both window-tracking and screenshot uploads go through an **offline
queue** (`OfflineQueue`/`OfflineQueueStore`, `desktop/src/main/offline-queue*.ts`):
every sample/capture is persisted to a local SQLite database
(`offline-queue.db`, in the same `userData` directory as the session file)
_before_ any network request is attempted, and drained in batches on a
periodic, jittered tick (matching the batched-ingest cadence in
`docs/TECH_DESIGN.md` §4). A dropped connection just leaves data queued
rather than losing it, and a batch that fails to send (network down,
backend unreachable, no session) retries later with exponential backoff
plus jitter instead of being dropped — so many devices coming back online
at once don't all retry in lockstep. See the doc comment atop
`offline-queue.ts` for the one known limitation this doesn't close:
delivery is at-least-once, not exactly-once (a crash in the narrow window
between the backend durably accepting a batch and this process deleting
the local rows can resend that batch) — closing it needs an idempotency
key on the backend's ingest endpoints, out of scope for this pass.

**Login only ever happens in the web app** (`docs/adr/0009-...`) — the
desktop app itself has no password form. Clicking "Log in" opens the web
app in your system browser to approve the device; logging out of the web
app also signs this device out automatically, next time it talks to the
backend. See "Logging in" below.

**The window is frameless** (`frame: false` in `src/main/main.ts`): the
renderer draws its own sun title bar, which is the drag region, with
minimise and close buttons. Close **hides the window to the tray**, it does not
quit, so tracking keeps running. Quit from the tray menu ("Quit Hi Day"),
which goes through the usual pause-on-quit path. Stock GNOME shows no tray
icons without the AppIndicator extension; there, launching Hi Day again
brings the hidden window back (single-instance lock → `showMainWindow`).
**Pinning to the taskbar / dock** Right-click the running icon: _Pin to taskbar_ (Windows),
_Options → Keep in Dock_ (macOS), _Add to Favorites_ (GNOME). Clicking the
pinned icon while the window is hidden brings it back (single-instance lock /
macOS `activate`). On Windows `app.setAppUserModelId("io.hiday.app")` makes the
pinned shortcut and the running window one icon rather than two.
The status bar has two shrink buttons: one to a 360×72 bar with just the
timer and start/stop, and one straight to the 68×68 square, so the
smallest view costs one click rather than two. An idle prompt or a
tracking error expands back to the full window automatically.

**Starting the timer when a working day begins** (`docs/adr/0029-...`) is
**on** unless somebody turns it off, under **Preferences → Start timer when
the computer starts** in the tray. It fires once per day *and* once per
power-on — either is an occasion — but never per launch, since a crash
relaunch or an update restart is the same machine on the same day. Both
matter: most people suspend rather than shut down, so the morning lid-open
is a new day on yesterday's power-on, while a machine rebooted at lunchtime
is a new power-on on the same day. The day is local midnight, the same
boundary the timer display counts from. A day a timer has already run on
is not an occasion, whoever started it: a restart later that day is an
interruption, not a morning. A boot id that cannot be read is not taken
for a new power-on either.

Because a suspended machine never relaunches anything, the renderer asks
again **on wake** as well as at setup — that is the only moment a new day
gets noticed there.

Start the day signed out and it waits: the app launches regardless (login
item registration happens before any auth check), and the timer starts at
the sign-in instead — once, so signing out and back in later the same day
does nothing. An unanswered idle question or a crash-recovered timer comes
first and takes that occasion's start with it, rather than leaving it to be
collected hours later. It tracks whatever the play button would, a dialog
says it happened with **Stop timer** and **OK**, and a refusal (a day the
organisation does not track, a spent work limit) goes to the notification
shelf instead, since nobody clicked anything.

**Start/Stop timer in the tray leaves the window where it is** — hidden
stays hidden, since that item is for someone who did not want to come back
to it. What it did arrives as a desktop notification instead ("Stopped timer
for Onja"), the way Hubstaff's does, and clicking that opens the app. A
refusal is the exception: a work time limit, or no Project to track against,
brings the window forward with the message, because an error in a window
nobody can see is an error nobody reads.

The **tray menu** is laid out like Hubstaff's (`src/main/tray-menu.ts`,
a pure template builder with its own spec): the timer (**Start/Stop
timer**, **Add time note…**, **Open Hi Day**), **Recent projects** (the
last three the timer ran against, kept in the session so signing out
forgets them; picking one goes through the renderer's own Project-row
click, except on the Project already running, where that click would
pause), the account (**Signed in as …**, the email and organisation,
**Sign out…**, confirmed first and then routed through the window's Log
out button), the web app (**Open dashboard**, **Add/Edit time**), and
the app (**Preferences**, **Check for updates…**, which always answers
with a dialog, **About Hi Day**, **Quit Hi Day**). Signed out, only the
items that need no account remain. **Add time note…** and **Add/Edit
time** open the web app's `/open/notes` and `/open/timesheet`, which
redirect into the signed-in organisation; the device knows its
organisation's name but not its id.

**Open dashboard** links to the web app. The backend sends that address on the
capture-settings poll from its own `FRONTEND_URL`,
so there is no second URL constant to keep in step with
`api-base-url.ts`, and moving to a new domain reaches every device
without a desktop release; `DESKTOP_WEB_URL` overrides it and `pnpm dev`
falls back to `http://localhost:3000`. **Start/Stop timer** presses the renderer's own play
button, so the Project resolution and conflict handling are the same.
**Preferences → Always on top (compact views)** is a checkbox covering the 360×72 bar and
the 68×68 square — unticking it is how you undo it. The full window never
floats: at 360×600 it is the app rather than a widget, and floating it
would put it over the work being tracked (`shouldPin`,
`window-pinning.ts`).

On approval, the app registers itself as a Device against your account
(see the backend's auto-registration flow in `backend/src/devices/`)
using a UUID generated on first run and persisted under Electron's
`userData` directory — not a hardware fingerprint.

## Running locally

1. **Start the backend** the app will log in against:

   ```bash
   nvm use 22 && pnpm --filter backend start:dev
   ```

   It listens on `http://localhost:3001` by default — that's what a
   _dev-mode_ desktop app (`pnpm dev`, i.e. `electron .`) talks to. See
   "Which backend the app talks to" below for how a packaged/installed
   build picks its URL instead.

2. **Launch the desktop app:**

   ```bash
   nvm use 22 && pnpm --filter desktop dev
   ```

   This runs `pnpm build` then `electron .`. A window should open showing
   a "Log in" button.

   Electron needs a display to run — it won't launch headless in a
   container with no X server. If you're developing inside one, run the
   build (`pnpm --filter desktop build`) and unit tests (`pnpm --filter
desktop test`) to verify, and defer launching the actual window to a
   machine with a desktop session.

3. **Log in.** You'll also need the web console running
   (`pnpm --filter frontend dev`, `http://localhost:3000`) with an account
   to approve against — either an existing one, or a fresh signup at
   `http://localhost:3000/signup`.

   Click **Log in** in the desktop app. It opens `/link-device?code=...` in
   your system browser (logging you in first if you weren't already), and
   the desktop app shows "Waiting for you to approve in your browser…"
   while it polls. Approve the device on that page — the desktop app picks
   it up within a few seconds and shows the logged-in screen. This
   registers the app as a Device on that account.

4. **Verify registration** in the web console's org **Devices** page
   (sidebar): a new row should appear with platform `Linux`/`macOS`/
   `Windows`, this machine's hostname, and status `Active`.

5. **Test remote sign-out**: click **Sign out** on that device's row. The
   app sends a heartbeat (`POST /devices/heartbeat`) every 60s while
   logged in, so this takes effect live — within about a minute the app
   switches back to the login screen on its own, without needing you to
   trigger any action by hand.

6. **Test that logging out of the web app signs the desktop out too**
   (ADR-0009): while the desktop app is logged in and its status poll is
   running (every 15s), log out of the web console. Within ~15s the
   desktop app should drop back to the "Log in" view on its own, with
   "You've been signed out — please log in to continue." — no restart or
   manual action needed.

7. **Test session persistence**: quit and re-run `pnpm --filter desktop
dev` — it should skip straight to the logged-in screen instead of
   showing the login view again.

8. **Test time tracking**: once logged in, press play — or click a
   Project in the list, and optionally pick a Task with the Task button —
   and the elapsed time should start ticking, polling
   `GET /device/time-entries/current` every 15s to stay in sync with
   whatever's actually running server-side. The one play/stop button ends
   the entry when pressed again (pausing _is_ stopping now — see
   `pending-timer-ops.ts`); clicking a different Project switches to it.
   Starting a _second_ timer while one is already
   running (e.g. from the web console's own start action, on the
   `organisations/:id/projects/:projectId/time-entries/start` route) shows
   the conflict and a **Stop the other timer and start this one** button
   instead of silently switching — see `docs/adr/0006-...` for why. The
   project list only shows Projects this account can log time against
   (`GET /device/projects` — org admin/manager sees every active Project;
   anyone else needs their own Project membership).

9. **Test window tracking**: toggle **Track window titles (desktop agent)**
   in the web console's org settings (`OrganisationSettingsForm`), _and_
   **Start timer** in this app (step 8) — both must be true for sampling to
   run; window tracking follows being clocked in, not merely being logged
   in. `CaptureSettingsGate` polls `GET /device/capture-settings` every 15s
   (and immediately on login/logout) and `TimerStatusGate` polls
   `GET /device/time-entries/current` every 15s (immediately on login/
   logout, and instantly on this app's own Start/Stop/switch actions).
   Samples aren't logged to this app's terminal — see step 10 to confirm
   sampling is actually happening via the web console instead. On Linux,
   `X11WindowTracker` reads the focused window straight from X11 on every
   session (Xorg, or XWayland clients on Wayland). On a Wayland session
   (`$WAYLAND_DISPLAY` set) on GNOME, a Wayland-native window comes from
   `GnomeWindowFocusTracker` (see `docs/adr/0016-...`) via AT-SPI2 once
   you've switched focus at least once after the timer starts — before any
   window activation has been observed, such a window falls back to
   `titleUnavailableReason: 'not-exposed'` with both fields null. A
   non-GNOME Wayland session (or one with no working accessibility bus at
   all) gets that same `'not-exposed'` fallback for Wayland-native windows
   permanently instead — this is a known, informational, un-fixable-from-here
   gap for those cases (no "Grant Access"-style button, since there's
   nothing to grant). macOS-specific behavior (the Screen Recording banner,
   "Grant Access", and the 15s grant-detection poll) needs a real Mac to
   verify — see `docs/adr/0011-...` for the migration that fixed
   `0009-...`'s known macOS title-reading gap (window titles are gated by
   Screen Recording access, not Accessibility — this app now checks and
   requests the right permission).

10. **Test app-activity reporting**: with window tracking running (step 9),
    wait at least 60s (`AppEventUploader`'s flush interval — stopping the
    timer flushes immediately instead of waiting) then open the web
    console's **Activity → Apps** tab
    (`/organisations/:id/activities/apps`). It should show today's foreground
    apps with time spent and percent used, aggregated from the uploaded
    samples — this is now the primary way to confirm window tracking is
    actually working, since samples aren't logged locally. See
    `docs/adr/0010-...` for the reporting pipeline.

11. **Test the update notice**: temporarily lower the `version` in
    `desktop/package.json` (e.g. to `0.0.1`), then `pnpm --filter desktop
dev` — since that's older than the latest `desktop-v*` release on
    GitHub, a banner should appear under the title reading "Version X.Y.Z
    is available." with a **View update** button (opens the releases page)
    and a dismiss (**×**). Revert the version change afterward — this
    isn't a real version bump, just a way to trigger the "outdated" case
    locally, since your real dev build is normally the newest thing around.
    This only exercises the manual GitHub-check fallback (`update-checker.ts`)
    — `startAutoUpdater` (`src/main/auto-updater.ts`) no-ops entirely under
    `electron .` (`!app.isPackaged`), so the silent win/linux download path
    below can only be tested from a real packaged build against a real newer
    release, not from `pnpm dev`.

12. **Test screenshot capture**: toggle **Enable screenshots** in the web
    console's org settings (same form as step 8's window-tracking toggle),
    set a short frequency (e.g. 1 minute) to avoid a long wait, and
    **Start timer** — both must be true, same Hubstaff-style rule as
    window tracking. `CaptureSettingsGate`'s existing 15s poll picks up
    the change automatically (no separate poll — see docs/adr/0012-...).
    Like window tracking, nothing is logged to this app's own terminal;
    confirm it worked via the web console's Activity → Screenshots tab
    (`/organisations/:id/activities/screenshots`), which lists today's
    captures for the signed-in member with a thumbnail per screenshot. On
    macOS, granting Screen Recording via the same banner step 8 describes
    is required for screenshots too (same permission, one banner covers
    both — see docs/adr/0012-...). On a Wayland session, the same banner
    appears with different text ("Screenshots are off — needs a one-time
    screen access grant.") and **no** "Open System Settings" fallback
    button (there's no equivalent settings pane); clicking **Grant Access**
    calls the `org.freedesktop.portal.Screenshot` D-Bus portal directly
    (`screenshot-portal.ts` — not `desktopCapturer`/ScreenCast, which pops
    the OS's own "share your screen" picker on every call and has been
    observed to crash the app if that picker is canceled). Approve that
    one dialog once and every later tick captures silently — verified live
    against a real GNOME/Wayland session — with no repeat prompt. The
    choice survives closing the lid and locking: no screenshot is taken
    while the screen is locked (`screen-lock.ts`; GNOME answers a
    remembered choice with the picker then), and a remembered choice is
    only given up after three rejected ticks in a row. GNOME remembers a
    choice as one particular screen, so one is kept per screen setup
    (`screen-setup.ts`: the laptop alone, with a monitor, the lid closed on
    a monitor). On GNOME a setup is its physical monitors by maker, model
    and serial (`org.gnome.Mutter.DisplayConfig`), so hot desks with
    identical monitors each get their own; elsewhere Electron's screen
    names and sizes stand in. A setup never granted shows the banner once and is never
    tried silently, since GNOME forgets a choice tried while its screen is
    missing.

13. **Test the passive disclosure notice** (see `docs/adr/0015-...`): in
    the web console's **Settings → Consent & disclosure** page, write some
    disclosure text and click **Publish**. With a capture setting already
    on (step 9 or 10), window tracking/screenshots/activity should already
    be running normally — publishing disclosure text never pauses or gates
    them. The next time this device reaches the logged-in screen (a fresh
    pairing, or `refreshDisclosureBanner`'s check on relaunch, or its next
    15s poll mid-session) it should show a non-blocking banner with that
    text above the timer, not instead of it. Click **Got it**: the banner
    should disappear, and confirm `POST /device/consent` recorded a
    `granted` `ConsentRecord` and a `device_consent.granted` `AuditLog`
    entry — purely for the record, since capture was already running
    throughout. Publish a _new_ version while this device stays logged
    in: on its next 15s poll the banner should reappear with the new text
    (capture keeps running uninterrupted the whole time).

14. **Test auto-launch at login**: install a packaged build (`dist:linux`/
    `dist:win`/`dist:mac`, or a real installer on Windows/macOS — see
    **Building installers** below) and launch it once. On Windows, check
    Task Manager's **Startup apps** tab; on macOS, **System Settings →
    General → Login Items** — "Hi Day" should show up enabled in
    either, without you having flipped anything by hand. On Linux, instead
    check that `~/.config/autostart/io.hiday.app.desktop`
    exists and `Exec=` points at a real, runnable path (the mounted
    AppImage's own file if you ran the `.AppImage` directly, or
    `/opt/Hi Day/hiday` for a `.deb` install) — log
    out and back in (or reboot) to confirm the app actually launches on its
    own. `pnpm dev` never touches any of this (`app.isPackaged` guards it).

15. **Test the renderer-crash recovery**: with the app running
    (`pnpm --filter desktop dev`), open DevTools (renderer) and run
    `process.crash()` in its console. The window should disappear and a
    fresh one reopen within a second or two, back on whatever screen
    (logged-in/login) you were on — check the terminal for a `[renderer]
gone: crashed` log line. A running timer should still show as running
    once the new window loads (it was never touched — only the window
    itself died, not the main process).

16. **Test working offline** (see `docs/adr/0025-...`). Unplugging at the
    right moment is impractical, so set `WM_SIMULATE_OFFLINE=1` — `ApiClient`
    then behaves as though nothing can be reached, in front of every
    request, which is what being offline actually looks like. Dev builds
    only: an installed app ignores it and every other `WM_*` override, so
    nobody can switch off their own uploads (`isPackagedBuild`,
    `src/main/tuning.ts`).

    First, while **online**, log in and let the app settle: that is what
    fills `offline-cache.json` in the `userData` directory. Quit, then:

    ```bash
    WM_SIMULATE_OFFLINE=1 pnpm --filter desktop dev
    ```

    - The logged-in screen should show **your project list**, not an empty
      one, and the status line should read **"Can't reach Hi Day —
      retrying"**. There should be **no red error** above the timer: being
      offline is a supported state, not a fault.
    - **Today's total should be the figure you left**, not `0:00` — unless
      it is now a different calendar day, in which case it correctly
      starts clean.
    - **Press play.** The clock should start. `userData` should now hold
      `pending-timer-ops.dat`, the queue encrypted with the OS keychain
      (`queue-sealer.ts`), so it can't be read or edited by hand. On a
      Linux machine with no keyring it is plain `pending-timer-ops.json`
      instead, holding a queued `start` with an `opId`.
    - **Force-kill and relaunch, still offline** (quitting normally stops
      the timer, so there would be nothing to recover). Under two minutes
      the timer simply carries on — there is nothing in doubt. Past that
      you are asked whether you were still working; **No** ends it where
      the app was last seen alive. Past an hour it is not asked at all.
      `WM_CRASH_RECOVERY_FLOOR_MS=1000 WM_CRASH_RECOVERY_WINDOW_MS=5000`
      brings all three bands within a few seconds of each other.
    - **Restart without the variable.** The queue replays with the times you
      pressed the buttons, not the time you reconnected, and the status
      line goes back to "Synced just now".

    To exercise the **quit-time dialog**, **Quit from the tray** —
    online, offline, timer running or not. Something always appears, so
    the window never sits there unexplained while the timer's stop goes
    over the network: "Closing Hi Day / Saving your tracked time" when
    there is nothing queued, or "Uploading data" with a falling
    **Remaining records** count when there is. The app quits on its own
    once the count reaches zero, and gives up after five seconds either
    way (`WM_QUIT_DRAIN_LIMIT_MS`) — whatever has not gone up stays
    queued for the next launch. **Close** quits immediately instead, leaving the
    data queued for the next launch — which is safe, and is what
    Hubstaff's own docs describe for quitting mid-upload. A system
    shutdown or `SIGTERM` deliberately skips the dialog: nobody is
    looking, and the OS will not wait for it.

    To exercise the **sync-backlog** warning, stay offline with a timer
    running until the threshold passes. It defaults to five minutes;
    `WM_BACKLOG_WARNING_MS=10000` shortens it to ten seconds so a test run
    need not wait it out (the same `intervalFromEnv` knob the capture
    intervals use, and the one to turn if it proves too eager or too slow
    in real use). An **"Uploading data" dialog** should appear once,
    raising the window, with a Close button — and a banner behind it
    saying the tracked data has not been uploaded and that nothing is
    lost. Closing the dialog must leave the banner up: the data still has
    not gone anywhere. The dialog does not return for the same stretch,
    only for a later one. Bring the backend up and both should withdraw
    themselves once the queue drains.

    To exercise the **refused-hours** dialog, queue a start offline against
    a Project, archive that Project in the web console, then reconnect: the
    app should say which time could not be saved rather than dropping it.

    To exercise the **capture trust window**, hand-edit `lastContactAt` in
    `offline-cache.json` to more than seven days ago and relaunch offline:
    screenshots and window tracking should stop, with a notice saying so,
    while the timer keeps working.

To test the actual packaged installer instead of the `electron .`
dev shortcut, see **Building installers** below and run the built
AppImage/`.deb` directly.

## Which backend the app talks to

Hi Day is self-hostable, so most installs are not talking to hiday.io.
There is a **Server** field on the login screen for exactly that, collapsed
by default because the built-in address is right for everybody on Hi Day
Cloud.

`resolveApiBaseUrl` (`desktop/src/main/api-base-url.ts`) picks the API base
URL in this order:

1. `DESKTOP_API_URL`, if set, in a dev build (`pnpm dev`). It wins there.
   The Server field goes read-only and says why, rather than
   disappearing. An installed app ignores it, and `DESKTOP_WEB_URL` too:
   set before launch, it would send the device's token and hours to
   another server without a sign-in. Point an installed build at staging
   with the Server field instead.
2. The server typed on the login screen, remembered on this machine.
3. Otherwise, [`app.isPackaged`](https://www.electronjs.org/docs/latest/api/app#appispackaged):
   an installed `.exe`/`.dmg`/`.AppImage` defaults to the production API
   (`https://api.hiday.io`); `electron .` (dev mode) defaults to
   `http://localhost:3001`.

The env var alone used to be the only way to change this, which an
_installed_ app cannot see — so a self-hoster had to build their own
desktop app to reach their own server. That is what the field fixes.
The same reasoning keeps the packaged default off localhost: an installed
app has no shell environment to inherit, and an env-var-only default would
leave every real user's copy silently failing to reach `localhost`.

### The Server field

- Stored in `setup-state.json` (`rememberServerUrl`), **not** in the
  session — signing out must not forget the address you need in order to
  sign back in.
- Validated before it is saved (`validateServerUrl`). HTTPS is required,
  except for `localhost`, `127.0.0.1`, `*.local` and the private ranges
  `10/8`, `192.168/16` and `172.16/12`: a device token travels on every
  request, and a self-hosted server on an office LAN very often has no
  certificate.
- Normalised (`normaliseServerUrl`) so a trailing slash cannot produce
  `https://host//path`, and the same server typed two ways is one string.
- Checked for a reply before saving, with a `GET /config` — the backend's
  one unguarded endpoint, so a 200 means a Hi Day server genuinely serving
  rather than anything listening on the port. Nothing is written if it
  fails, so a typo leaves the working address in place.
- `ApiClient` reads the address per request rather than capturing it, so
  changing servers does not require rebuilding the uploaders, queue and
  tray that were handed the client at startup.

If the Hi Day Cloud API URL ever changes, update `PRODUCTION_API_URL` in
`api-base-url.ts` and re-cut a release.

## Self-hosting the agent

A company running their own Hi Day has two ways to get the desktop app to
their staff.

### Use the official build (recommended)

Install from
[`onja-org/hi-day-releases`](https://github.com/onja-org/hi-day-releases)
as everybody else does, then on the login screen open **Self-hosted?
Change server** and enter the backend's address — `https://api.example.com`.

That address is kept in `setup-state.json` in the app's own data
directory, so it survives logging out, re-pairing and an update installed
over the top. Staff set it once.

Auto-updates keep coming from `onja-org/hi-day-releases`, which is what
you want: the same open-source agent, updated, pointed at your server.
Nothing about using your own backend makes Onja's builds less
appropriate.

### Build your own

The source is AGPL, so nothing stops you:

```bash
pnpm --filter desktop dist:linux    # or dist:win / dist:mac
```

Three things to know before you do.

**Change the `publish` block, or your build will be replaced by ours.**
`electron-builder.yml` writes it into the installed app as
`app-update.yml`, and the updater runs with `autoDownload` and
`autoInstallOnAppQuit` on:

```yaml
publish:
  provider: github
  owner: onja-org          # <- point this at your own releases
  repo: hi-day-releases    #    or remove it to disable updates
```

Leave it as it is and your customised build quietly becomes Onja's on the
next restart.

**Signing is yours.** Unsigned builds trip Gatekeeper on macOS and
SmartScreen on Windows. The certificates and their cost are your problem.
On macOS, `pnpm dist:mac:adhoc` builds without a certificate (see **Opening
a test build on macOS**), but such a build can't update itself.

**Two native sidecars need their own toolchains**: the .NET resolver on
Windows and the Swift Firefox helper on macOS. See **Building
installers** below.

Unless you mean to change how the agent behaves, the first option is far
less work and stays current on its own.

## Building installers

To cut a release that reaches users, follow [RELEASING.md](RELEASING.md). The
commands below only build installers locally.

```bash
pnpm --filter desktop dist:linux   # AppImage + .deb — works on Ubuntu, Pop!_OS, and most Debian-based distros
pnpm --filter desktop dist:win     # NSIS installer — build on Windows (or CI); needs the .NET 8 SDK on PATH
pnpm --filter desktop dist:mac     # dmg + zip, signed + notarized — on macOS; needs Xcode command line tools, the Developer ID certificate and notary credentials (RELEASING.md)
pnpm --filter desktop dist:mac:adhoc  # same, ad-hoc signed: for a Mac without the certificate
```

`dist:mac` signs with the **Developer ID Application** certificate in your
keychain and notarizes with the credentials in your environment (see
RELEASING.md's one-time setup). Without either, electron-builder only warns
and builds something Gatekeeper blocks, which is why `release.sh` checks
for both first and verifies the result before uploading.

### Opening a test build on macOS

Release builds open like any other Mac app. A `dist:mac:adhoc` build is
ad-hoc signed — signed, but with no Apple-verified publisher — and macOS
opens it once you let it:

1. Open the `.dmg` and drag **Hi Day** into **Applications**. Use the
   `arm64` build on Apple Silicon and `x64` on Intel.
2. Open Hi Day. macOS refuses because the developer can't be verified —
   click **Done** (or **OK**).
3. Go to **System Settings → Privacy & Security**, scroll to **Security**,
   and click **Open Anyway** next to the Hi Day message. Confirm with your
   password. From then on it opens normally.

If macOS instead says Hi Day "is damaged and can't be opened" (common with
a build downloaded through a browser), clear the download quarantine flag
and open it again:

```bash
xattr -cr "/Applications/Hi Day.app"
```

An ad-hoc signature changes on every build, so after installing a new test
build macOS asks for Screen Recording, Accessibility and Automation again.
Switching between an ad-hoc build and a signed one does the same, and the
first launch of the other kind asks for your password to use the "Hi Day
Safe Storage" keychain item: choose **Always Allow**, or Hi Day signs you
out.

`electron-builder` can only reliably produce a Windows or macOS installer
on that OS (or in CI using the matching runner) — it isn't practical to
cross-compile all three from one Linux machine. `.github/workflows/desktop-build.yml`
builds all three in parallel via a GitHub Actions matrix
(`ubuntu-latest` / `windows-latest` / `macos-latest`); trigger it manually
from the Actions tab (`workflow_dispatch`) and grab the built installers
from the run's artifacts.

`dist:win` and `dist:mac` each build a native side-car before invoking
`electron-builder` — `WinResolver.exe` via `dotnet publish` and
`firefox-ax-helper` via `native/darwin/firefox-ax-helper-swift/build.sh`,
respectively (see the comments on both in `electron-builder.yml`). Don't
invoke `electron-builder` directly for these two platforms: it has no way
to produce that output itself, and a missing `extraResources` source is
not an error electron-builder surfaces — it just silently packages without
it. That's exactly what happened here before this was wired into the
`pnpm` scripts: every past Windows installer shipped with no
browser-address-bar URL tracking at all (the `extraResources` path also
pointed at the wrong directory — `native/win/` lives at the repo root, not
under `desktop/` — so it never resolved even when someone did run the
`dotnet publish` step by hand first), and every past macOS installer
shipped without the Firefox helper, matching the "unverified on real
macOS hardware" limitation below.

### App icon

The icon is the Hi Day sun mark — the same as the web app's favicon
(`frontend/src/app/icon.svg`; every brand file lives in
`frontend/public/brand/`). `build/icon.svg` is the source; the files
actually used are generated from it and committed:

- `build/icon.png` — 1024px, padded macOS-style. electron-builder turns it
  into the macOS `.icns`.
- `build/icons/NxN.png` — Linux, 16–512px, downscaled from `build/icon.png`.
  Must stay ≤512px: a lone 1024px icon isn't in hicolor's size list, so
  GNOME shows the generic gear in the launcher.
- `build/icon.ico` — Windows, 16–256px, from the full-bleed web SVG so it
  stays legible at small taskbar sizes.
- `src/main/assets/icon.png` — 512px, the `BrowserWindow` icon (Linux's
  window/taskbar icon, and `pnpm dev` on every OS).

If the mark or brand colour changes, re-render those from the SVGs
(any SVG rasteriser works) rather than editing the PNG/ICO files directly.

### Window tracking (`@paymoapp/active-window`) — packaging notes

`@paymoapp/active-window` ships prebuilt native N-API addons for all three
platforms via `prebuildify`/`node-gyp-build` (no `@mapbox/node-pre-gyp` or
similar download-on-install step, unlike `get-windows` — see
`docs/adr/0011-...`), and needed two non-obvious fixes to survive
packaging (both verified by actually running `pnpm --filter desktop
dist:linux`, unpacking the resulting asar, and executing
`@paymoapp/active-window`'s `getActiveWindow()` directly from the packaged
output — not just assumed from source-mode success):

- **`asarUnpack: ['node_modules/@paymoapp/active-window/**/\*']`** in
`electron-builder.yml`— a native`.node`addon can't be`require()`d
  from inside an asar archive.
- **`node-gyp-build` is a direct dependency of `desktop/package.json`**,
  even though nothing in this app's own code imports it — it's
  `@paymoapp/active-window`'s own runtime dependency (the thing that
  actually locates and loads the right platform prebuild), but
  electron-builder's dependency walker didn't pull it into the packaged
  `node_modules` on its own under this repo's pnpm-workspace layout,
  leaving a packaged build silently failing to load
  `@paymoapp/active-window` at all (`Cannot find module
'node-gyp-build'`) despite working fine under `pnpm dev`. Declaring it
  directly resolves it, the same fix shape as `get-windows`'
  `@mapbox/node-pre-gyp` issue before it, if for a different underlying
  reason — see `docs/adr/0011-...` for the full story.
- **Still verify on macOS/Windows via the CI matrix above** — only the
  Linux target has been built and runtime-verified from this repo's own
  dev environment; `npmRebuild` (electron-builder's default `true`) ran
  successfully here, but hasn't been confirmed on the other two OSes.

**Idle handling** (`docs/adr/0028-...`): nothing happens before the
organisation's idle timeout. Coming back inside it carries on as if nobody
had left, and that includes the laptop having slept meanwhile: sleep leaves
the timer running, and waking past the timeout ends the entry where input
stopped and asks (`src/main/sleep-hold.ts`). At the
timeout, tracking stops where input stopped, and the Keep/Discard prompt
waits for an answer: Keep counts the idle stretch, and Discard drops only
it, restarting from when the person came back. The waiting prompt is kept on
disk (`idle-hold.json`), so a reload, a relaunch or a crash brings it back
rather than losing the time — and it is written again every time the prompt
goes up, since the not-tracking reminder stays quiet for exactly as long as
a hold is stored. One question at a time: no dialog opens over another. If a
timer is started some other way while the question waits — the tray, the
web, another device — the question is settled by that start, and the notice
line says how many idle minutes went uncounted rather than letting them
disappear quietly.

With idle handling **off** there is no timeout, so the crash-recovery
floor stands in for it: a sleep under two minutes carries on as one entry,
and a longer one ends the entry at the sleep itself and says so on waking
("Your timer stopped at 10:05 when the computer went to sleep.").

**A stop Hi Day makes itself always says why** (`src/renderer/app-stop.ts`).
An update restart leaves the entry open, the way a crash does, and crash
recovery decides at relaunch: back within two minutes it carries on, up
to an hour it asks in the update's words, and past that it ends the entry
where Hi Day was last seen and says so. A shutdown or restart of the
computer still stops the timer, and the next launch says why. So does a
crash relaunched more than an hour later, which ends the entry where Hi Day
was last seen ("…when Hi Day closed unexpectedly"), and a sleep before any
idle policy has been loaded, which stops the timer at the sleep.
`logs/timer.log` records launches, quits with their reason, and each
auto-start decision, so a report of a timer that stopped and started by
itself can be traced.

If Keep or Discard is refused, the reason is shown inside the question
itself — a dialog over it would bury it, and the red line above the timer
sits behind it. Offline neither is refused: both are queued and replayed
with their original times.

**The not-tracking reminder** comes after any stop, and when Hi Day made
the stop itself — an idle timeout, an auto-subtract, a sleep, a work time
limit, the allowed-apps setting, a quit, a shutdown or a crash — it leads
with why ("Your timer stopped at 10:05 after 20 minutes with no mouse or
keyboard activity."). The last such stop is kept on disk
(`src/main/last-stop.ts`), so a relaunch in between does not lose it, and
is cleared when the person starts or stops the timer themselves. After an
idle stop the reminder also offers **I was working, keep that time**,
which starts again from where the entry ended with the gap flagged as idle
time kept, as an idle Keep does. It stays quiet while an idle question is
waiting, since that question is the explanation, and comes down as soon as
a timer is running, whoever started it — the tray menu included. Each stop
also sends its reason to the server, which shows admins **Stopped by Hi
Day** with the reason on the timesheet. See `docs/adr/0028-...`.

## Known limitations (this pass)

- **On Linux, running this app turns on the session's accessibility bridge
  (`org.a11y.Status.IsEnabled`) permanently, and never turns it back off.**
  See `docs/adr/0016-...`: this is what makes GNOME window tracking work at
  all under Wayland, but it's a real, user-visible, session-wide side
  effect — GNOME's own Accessibility quick-setting will show as on for as
  long as this app has run at least once in that session. Deliberately
  never reverted on quit, since another AT-SPI consumer (a real screen
  reader, or this app's own URL-tracking resolver) may depend on it staying
  on, and there's no reliable way to tell whether this app was the one that
  turned it on.
- **Windows is unsigned.** No Authenticode certificate yet, so Windows
  SmartScreen warns on install — see `docs/TECH_DESIGN.md` §5. macOS
  release builds are Developer ID signed and notarized.
- **The first signed macOS release is a manual install.** Builds from
  before signing were ad-hoc signed, so they never try to update
  themselves: they show the "View update" banner, which opens the releases
  page. After installing the signed build over the old one, macOS asks
  again for Screen Recording, Accessibility and Automation (the app's code
  identity changed) and once for the keychain (choose **Always Allow**).
  Stop the timer and let it sync first: if the keychain prompt is refused,
  Hi Day signs out and sets aside anything still queued offline. Every
  release after that updates itself and keeps the grants.
- **Silent auto-update.** `src/main/auto-updater.ts`
  wraps `electron-updater`, checking the same public releases repo every 4h
  (and once at launch) and silently downloading a newer release when found;
  the banner switches to "Restart now" once it's ready, or installs on the
  next normal quit either way (`autoInstallOnAppQuit`). On macOS it only
  works for Developer ID signed builds: Squirrel.Mac refuses an update
  whose signature doesn't match the running app's, so an ad-hoc build
  falls back to the manual flow (`src/main/update-checker.ts`, checks
  GitHub and links to the releases page). macOS updates can't be held
  back by OS version (electron-updater compares against the Darwin kernel
  version), so an Electron upgrade that raises the macOS floor above 12
  would be pushed to Macs it can't run on. Treat that as a release
  decision. On Linux this also only works when
  actually running the **AppImage** build; a `.deb` install has no
  self-update path and falls back to the same manual banner. Safety is
  electron-updater's own: a downloaded update is verified against the
  release's published sha512 before it's ever applied, so a corrupt or
  tampered download is discarded rather than installed — there's no
  automatic _rollback_ of a release that passed that check but turns out to
  be broken behaviorally, though; that's a "cut a new release" problem, not
  something the client can undo on its own. Unverified against a real
  Windows/macOS CI run — only exercised locally on Linux so far.
- **Auto-launch at login now covers all three platforms, via two different
  mechanisms.** `src/main/auto-launch.ts` uses `app.setLoginItemSettings`
  on Windows/macOS (Electron's own API, native to both). Electron has no
  equivalent on Linux, so `src/main/linux-autostart.ts` writes an XDG
  Autostart `.desktop` entry into `~/.config/autostart/` instead — the
  freedesktop-standard mechanism every mainstream desktop environment
  (GNOME, KDE, XFCE, Cinnamon, …) already honors, no root required. Written
  fresh on every launch of a packaged build (not just the first), which
  matters for an AppImage specifically: it re-resolves `$APPIMAGE` each
  time, so a stale entry from before a self-update can't point at a mount
  that no longer exists. Never runs under `electron .` (dev), which would
  otherwise register the dev binary itself as a login item. Removal
  (`disableLinuxAutostart`) exists and is tested but isn't wired to an
  uninstall hook yet — same as `removeBrowserActivation` in
  `resolvers/linux/browser-activation.ts`, which has the same gap.
- **A main-process crash relaunches automatically; a true native segfault
  doesn't.** `process.on('uncaughtException'/'unhandledRejection')` in
  `main.ts` relaunches the whole app (`src/main/crash-recovery.ts` caps
  this at 3 relaunches per rolling minute, so a crash that happens on every
  single startup doesn't loop forever), and a renderer-only crash
  (`render-process-gone`) just recreates the window without touching
  main-process state at all. Either way nothing is lost on restart: the
  session, the running timer, and the offline queue all already live on
  disk or on the server, never only in memory (see AuthStore,
  OfflineQueueStore, and the pause-before-quit flow). What this **can't**
  catch is a hard native crash (a segfault inside V8, Node, or a native
  addon) — that kills the process before any JS handler gets a chance to
  run, and nothing here supervises the process from _outside_ it (no
  systemd/launchd/Scheduled-Task wrapper). That gap is a known, accepted
  limitation of this pass, not something silently assumed away.
- **`package.json`'s `author`/`homepage` are placeholders** (electron-builder
  requires both to produce a `.deb`). Replace with a real product contact
  before shipping this outside the team.
- **Session storage falls back to plaintext** if the OS has no available
  keyring (e.g. a Linux box with no `gnome-keyring`/`kwallet` running) —
  `safeStorage.isEncryptionAvailable()` covers the common case but isn't
  guaranteed everywhere.
- **The offline queue's delivery is at-least-once, not exactly-once** — see
  the "offline queue" paragraph above and the doc comment atop
  `offline-queue.ts` for the narrow crash window this leaves open, and why
  closing it needs a backend change out of scope here.
- **Lowering an org's screenshot retention isn't retroactive.** Each
  screenshot's deletion date is fixed at capture time from whatever
  `screenshotRetentionDays` was set then — shortening the setting later
  only affects screenshots captured after the change, not existing ones.
  See the `Screenshot` entity's own comment and `docs/adr/0012-...`.
- **Screenshot capture is unverified on real macOS hardware.** Nobody on
  this project has a Mac, so that side of the Screen Recording permission
  flow remains unverified.
- **Wayland screenshot capture goes through a different portal than X11/
  macOS, gated behind its own one-time grant** (`screenshot-portal.ts`,
  `ScreenshotSampler.captureBuffer()`): Electron's `desktopCapturer` goes
  through the xdg-desktop-portal ScreenCast API under Wayland (unlike X11,
  which needs no such round-trip), which would pop the OS's own "share your
  screen" picker on every single tick — and canceling that picker has been
  observed to crash the whole app — so it is never called there at all.
  Instead, Wayland captures go through the separate
  `org.freedesktop.portal.Screenshot` interface directly over D-Bus: a
  single request/response with no live stream to cancel out from under, so
  it doesn't share that crash. It only ever captures silently
  (`interactive: false`) once a person has clicked **Grant Access** in the
  capture-permission banner at least once (`setup-state.json`'s
  `waylandScreenshotGranted`, kept across sign-out, mirroring the macOS
  Screen Recording flow) —
  verified live against a real GNOME/Wayland session: one approved
  `interactive: true` call was enough for every later `interactive: false`
  call to keep capturing with no repeat dialog. KDE's portal backend is
  less consistently reported to remember that grant the same way GNOME's
  does, and hasn't been verified on this project — a tick there may simply
  keep emitting nothing (same "unlucky failure" fallback as any other
  capture error) rather than silently succeeding.
- **On GNOME/Wayland, the Screenshot portal plays the camera-shutter sound
  and flashes the screen on every capture**, with no option to turn either
  off. So **Grant Access** now asks the ScreenCast portal first
  (`screencast-portal.ts`, `wayland-silent-capture.ts`): the person picks a
  screen once and the choice is remembered as a restore token
  (`setup-state.json`'s `waylandScreenCastToken`, single-use, replaced on
  every capture). Each tick then opens a session with no picker, pulls one
  frame from PipeWire with `gst-launch-1.0 pipewiresrc` and closes it again.
  There's no sound or flash, only GNOME's screen-sharing icon in the top bar
  for about a second. This needs ScreenCast portal v4+ (GNOME 43+) and
  GStreamer's PipeWire plugin (the `.deb` recommends `gstreamer1.0-tools` and
  `gstreamer1.0-pipewire`). Without them, or if the token stops working
  (e.g. a monitor unplugged), capture falls back to the Screenshot portal
  path above, sound included. A token the portal rejects is dropped at once
  so the picker never shows up on a tick. Verified live on GNOME Shell 46 / Ubuntu 24.04 Wayland
  (portal v5): the first grant answered in 36s of human clicking, and every
  later capture answered in **7ms with no picker**, returning a real
  1920x1200 frame. Note the restore token came back *unchanged* both times —
  GNOME doesn't rotate it, though the interface permits a backend to, so
  whatever comes back is what gets stored.
- **An install that granted the old Screenshot portal has to be moved
  across, and can't move itself.** Its grant still satisfies the permission
  check, so the banner carrying the only **Grant Access** button stays
  hidden and the ScreenCast token can never be obtained — every tick keeps
  going out through the noisy portal forever. `waylandCaptureIsNoisy` on the
  permission status names that state (granted, but through the loud path,
  *and* the silent grant is actually obtainable here) and brings the banner
  back with its own wording. Capture is deliberately **not** stopped
  meanwhile: the screenshots an organisation asked for keep arriving, with
  the sound, until someone clicks once. Where the silent path is impossible
  (no GStreamer, portal older than v4) the flag is false and nothing is
  offered — the noise is then the price of having screenshots at all.
- **App-activity "time spent" is an approximation, not a measured
  duration.** Each sample is assumed to represent
  `DEFAULT_WINDOW_SAMPLE_INTERVAL_MS` (5s) of foreground time — see
  `docs/adr/0010-...`.
- **macOS window title reading now checks the permission that actually
  gates it.** `docs/adr/0009-...` originally recorded this as a
  deliberately-accepted gap: `get-windows` gates `title` on the Screen
  Recording permission, not Accessibility, but that pass checked/prompted
  for Accessibility only. The migration to `@paymoapp/active-window`
  (`docs/adr/0011-...`) fixed this as a side effect — that library's own
  permission model _is_ Screen Recording (`requestPermissions()`), so the
  banner, "Grant Access" prompt, and status check all target the right
  permission now. Still unverified on real macOS hardware — nobody on this
  project has a Mac — so treat "does title actually populate once granted"
  as confirmed by the library's own docs, not by this repo's own testing.
- **Xorg on Ubuntu 22.04 recorded no apps at all — fixed.** The Xorg branch
  used `@paymoapp/active-window`, whose Linux binary needs glibc 2.38; on
  22.04 (glibc 2.35) it never loaded and every sample came back empty, with
  nothing to say so. Linux now reads X11 directly on every session, and the
  Devices page shows each device's app-capture status. Still to confirm on a
  real affected 22.04 Xorg machine — see `docs/adr/0026-...`.
- **Wayland gave no app name either, not just no title — fixed on GNOME, still
  a real gap elsewhere.** Neither `get-windows` nor `@paymoapp/active-window`
  provides any window/app information at all under Wayland (both only
  support X11 on Linux, "for security reasons" per their docs). XWayland
  clients are read from X11 directly (`X11WindowTracker`). On GNOME,
  `GnomeWindowFocusTracker` (see `docs/adr/0016-...`) now fills this via
  AT-SPI2 instead, verified live against a real GNOME Wayland session — a
  sample only falls back to `{ appName: null, title: null,
titleUnavailableReason: 'not-exposed' }` before the first window
  activation this session has seen, or on a non-GNOME Wayland session (or
  one with no working accessibility bus at all), where this remains an
  accepted gap matching this app's existing "Linux best-effort" support
  level (idle detection has the same caveat). See `docs/adr/0009-...` for
  the original deferral and `docs/adr/0016-...` for the fix.
