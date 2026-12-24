# End-to-end run against a local backend

Drives the real binary over AT-SPI (Linux, a desktop session):

1. Sign in.
2. Approve the pairing as an existing local user, with no browser and no signup email.
3. Pick a project, then Start.
4. Compare the on-screen clock with the server.
5. Stop, then Sign out.

**Never with your real HOME.** The scripts write the app's data folder and keyring, and `cleanup.sh` deletes that folder, so every script sources `guard.sh` first and refuses to run when HOME or XDG_CONFIG_HOME is your real one. `run.sh` sets up a scratch one and runs a script in it:

```bash
scripts/e2e/run.sh close                 # HOME is $TMPDIR/hiday-e2e-home (or HIDAY_E2E_HOME)
scripts/e2e/run.sh surface ONLY="G H"    # extra VAR=value pairs go to the script
```

Its data folder is fresh each run. Before the script, the app is launched once and quit, because a fresh HOME's first launch shows "One quick step" (the browser launchers), and its Continue restarts the browsers on the real desktop.

The scripts set developer overrides (`HIDAY_IDLE_POLL_MS`, `HIDAY_FAKE_IDLE_FILE`, `DESKTOP_API_URL`, …). A release build ignores them unless it was built for testing, so build the binary they run with the feature:

```bash
docker/build-linux.sh build --release --features dev-overrides
```

`packaging/build-linux-packages.sh` rebuilds without it, so build again after packaging. A run against a build that ignores the overrides logs `ignored in this build (developer overrides): …`.

```bash
# The backend running on :3001, then:
export PGPASSWORD=…                         # local Postgres password
export HIDAY_E2E_USER_ID=<users.id>         # a local user in an org with projects
export HIDAY_E2E_PROJECT="<project name>"   # one of that user's projects
export HIDAY_BACKEND_ENV=…/backend/.env       # holds JWT_SECRET (gitignored, so not in a fresh worktree)
export HIDAY_E2E_DB=<database>              # the one that backend uses; default workforce_monitoring
scripts/e2e/e2e.sh x11        # or: wayland
scripts/e2e/cleanup.sh        # delete the rows the run created (local dev DB only)
```

- `jwt.py` mints a 15-minute access token from `backend/.env`'s `JWT_SECRET`, without printing the secret. The approval endpoint needs nothing more than the `access_token` cookie with `sub` set to the user id.
- `bin/xdg-open` captures the approval URL instead of opening a browser.
- Set `HIDAY_DEBUG_TIMER=1` (the script does this) and the app logs each clock change with a Unix timestamp, so it can be lined up against the entry's `startedAt`.

## Refused offline time: `refusal.sh`

Signs in, then quits and queues a start 40 days back, past the 30 days a device may reach, so the server really refuses it. On relaunch the dialog names the start with its date and the server's reason, says the timer is stopped, and offers **Resume timer**, which starts one now. Same env as `e2e.sh`.

## Group 0 of the completion plan: `group0.sh`

Covers the bugs fixed first (`docs/completion-plan.md`, group 0). The URL reader is Electron's scripted mock, as in `url-capture.sh`, and idle is read from a file holding 0. Prints counts and hosts only, never titles.

- **A.** Window titles on, then off: what's queued on disk carries no title once they're off.
- **B.** A cancelled sign-out (offline, "Stay signed in"): website readings carry on.
- **C.** A stop made offline stays on today's total across an offline refresh, an offline relaunch and the replay.
- **D.** Relaunch with a cached mobile-only block, then with screenshots on and no grant: the notice and the "Allow screenshots" banner are back at once, and the stop isn't recorded twice.
- **E.** Quit with a website open: it's uploaded in the drain.
- **F.** The server revokes the session: the login screen shows, the offline cache is gone, and so are the website sessions, sent or not. The last stop and idle hold are cleared too, but nothing has made them by then, so only the unit test (`a_revoked_session_leaves_nothing_for_the_next_person`) proves those.

From a fresh HOME the first launch writes the browser launchers and shows "One quick step". Its Continue restarts the browsers running on the desktop, so the script never presses it; it relaunches instead.

## The window coming forward: `surface.sh`

Plan items 1.1–1.3, on a virtual X display with its own window manager, never the real screen: `docker build -t hiday-rs-wm -f docker/wm.Dockerfile docker` (Xvfb, openbox, xdotool). The script starts it on `:99` (`HIDAY_WM_DISPLAY` to change), and prints for each check whether the window is viewable, on top of the stacking order, the active window, and urgent. `SIGNED_OUT=1` runs A–C only, with no backend; `ONLY="G H"` runs those.

- **A, B.** Covered by another window, then minimised: a second launch brings it forward. On the build before 1.1 both stay where they were.
- **C.** Closed to the tray: "Open Hi Day" brings it forward.
- **D.** The idle question, someone away (idle 75 s), covered: raised and active.
- **E.** The same with no window manager, so nothing grants focus: the urgency hint is set, and cleared when the window is focused. (The root's stacking and active lists aren't kept then, so only viewable and urgent are printed.)
- **F.** Screenshots switched on mid-session. Someone active elsewhere (idle 0) gets a notification only: the window stays covered, with no banner. Someone away is raised, with the banner saying why.
- **G.** An hour added on the web while the window is in the tray: reopening shows it at once, not at the next 30 s poll.
- **H.** Tray Stop then Start: each notification closes the last one first (read off the session bus).
- **I.** A "Not tracking time" notification, then an alert-style reminder that raises the window: the notification is closed only once the window is focused after the 5 s dwell, not by the raise's own focus.

Notifications go to the session's real notification server, and the tray to its real panel, as in the other scripts. Every check forces X11 (`WAYLAND_DISPLAY=`): `wayland-surface.sh` covers a Wayland window.

## The window coming forward on Wayland: `wayland-surface.sh`

Plan 1.1 and 1.3 in a headless GNOME Shell of its own (`gnome-shell --headless --wayland --no-x11 --unsafe-mode`), under `env -i` and `dbus-run-session` with its own HOME, runtime dir and in-memory settings: nothing reaches the real desktop, its notifications or its keyring. The shell is driven and read through its `Eval`, which only works in unsafe mode, and that's only this private shell. It needs no backend: signed out, a cached 1-minute "Not tracking time" reminder is the notification. About 5 minutes, since it waits on reminders. `HIDAY_BIN=<path>` to run an older build against it.

- **A.** Covered by gnome-calculator, the reminder is clicked: Hi Day has focus.
- **B.** Minimised and covered, clicked: back and focused.
- **C.** Two reminders: one left in the message tray.
- **D.** A second launch, covered: with a launcher's activation token it comes forward; without one it stays covered.
- **E.** Closed to the tray, the reminder is clicked: back and focused.
- **F.** Covered, the tray icon clicked (`Activate` on the app's item, as a panel would): with the panel's token first (`ProvideXdgActivationToken`) it comes forward; without one it stays covered.
- **G.** Quitting after all that exits as a run with no activation does (the activation binding is never torn down, so nothing touches winit's closed display).

On the build before, A, B, D, E and F stay covered (E's window comes back, behind) and C leaves two. A headless shell has had no input, so the tokens it hands out are stamped 0 and lose to any focus; the script stamps them with the display server's time instead, as a real click would be. The shell has no tray host, so `sni-watcher.js` (gjs) stands in for one on the private bus: it takes the app's registration and says a host is there. Whether a real panel sends a token isn't covered.

## Idle, sleep, offline and quit: `offline-idle.sh`

```bash
export HIDAY_E2E_PROJECT_2="<another project>"
scripts/e2e/offline-idle.sh            # all scenarios, about 5 min
ONLY="D E" scripts/e2e/offline-idle.sh # just some
```

- **A.** Idle past the timeout: the entry is cut where input stopped and the "You were away" prompt appears. Discard restarts from the return.
- **B.** Short sleep: the entry is cut at sleep and resumes from the same instant on wake.
- **C.** Long sleep: on wake it asks, and Keep restarts from the sleep, so the gap counts.
- **D.** Offline: stop, start another project, quit and relaunch offline (projects come from the cache), start and stop again, then reconnect. Every op replays with its original time.
- **E.** SIGTERM while running: the timer is paused before exit.
- **G.** Idle past the threshold, then "Assign to another project…": the idle time is kept on Project Two. Its entry starts where input stopped, with the idle seconds recorded.
- `SEALED=1` runs it with the offline queue sealed, as it ships, and `queued` lists the queue's files instead of its contents. `ADOPT=1` queues D's first ops plain, as an older version would, and relaunches sealed, which must bring them across.
- **B2** (B′). Sleep with the network down, back before wake: the queued stop is flushed first and the resume is still seamless.
- **F.** Sleep while a startup refresh hangs (blackhole proxy): the handler finishes in about 1.5 s, and the hold time equals the signal time. Quit takes about 5 s, the upload budget (`drain.sh`): every request made while quitting ends by the deadline.

The X11 idle fallback has an ignored test, `cargo test -p hiday-core -- --ignored`. Under `dbus-run-session` there's no Mutter, so the test reads X11. XWayland lacks MIT-SCREEN-SAVER, so run it against Xorg or Xvfb.

For the run it sets the user's org `settings.idleThresholdMinutes` to 1, and removes it again on exit. Offline is simulated with a `socat` proxy on :3002 that is killed and restarted.

Test hooks in the app. Each one is off unless its variable is set:

| Variable | Effect |
| --- | --- |
| `HIDAY_FAKE_IDLE_FILE=<path>` | Reads the idle seconds from that file instead of the OS. |
| `HIDAY_IDLE_POLL_MS=1000` | Polls idle every second instead of every 10 s. |
| `HIDAY_DEBUG_POWER=1` | SIGUSR1 / SIGUSR2 act as logind sleep / wake. |
| `HIDAY_DEBUG_TIMER=1` | Logs each change to the clock, and each timer action (start, stop, switch, day split) with what asked for it. |
| `HIDAY_DEBUG_IDLE=1` | Logs each idle reading. |
| `HIDAY_DEBUG_FOCUS=1` | Logs each window sample (app and title) and AT-SPI activation. |
| `HIDAY_DEBUG_SETTINGS=1` | Logs each capture-settings poll. |
| `HIDAY_DEBUG_HEARTBEAT=1` | Logs each heartbeat body. |
| `HIDAY_DEBUG_HTTP=1` | Logs each failed API request, with its error and duration. |
| `HIDAY_QUEUE_FLUSH_MS=4000` | Runs the upload tick every 4 s instead of about every 60 s. |
| `HIDAY_ACTIVITY_SEGMENT_MS=200` | Activity segments of 200 ms instead of 10 s, so a period is 12 s instead of 10 min. |
| `HIDAY_BACKLOG_WARNING_MS=20000` | Warns about an unsent backlog after 20 s without an answer from the server, instead of 5 min. |
| `HIDAY_FAKE_LOCK_FILE=<path>` | Reads the screen lock ("1" or "0") from that file every second, instead of the screensaver. |
| `HIDAY_DEBUG_ACTIVITY=1` | Logs each activity sample as it's queued. |

## App capture: `capture.sh`

Covers:

- **Heartbeat:** capture health and the display session on the device row.
- **Window samples:** they become app events.
- **Outages:** samples queue in SQLite, and failed batches back off 30 s.
- **Stopping:** no samples after the timer stops.
- **`allowedApps=mobile_only`:** the notice shows and Start is refused. The script sets it, then restores it to `all`.
- **Sign-out:** the queue uploads before the session is revoked.

It prints app names only, never window titles. The test window renders through X11 (so the AT-SPI driver can see it behind other windows), while capture still treats the session as Wayland, going by `XDG_SESSION_TYPE`.


## Activity levels: `activity.sh`

About 2½ minutes. It uses 200 ms segments (a 12 s period), and a fake idle file decides which segments saw input.

- **A.** A busy period (100%), an idle one (about 0%), then Stop mid-period: the part-period is sent, out of 60 segments and never scaled up.
- **B.** Offline: a period closes and waits in SQLite, then uploads after the reconnect.
- **C.** SIGTERM mid-period: the part-period is queued before exit and sent at the next launch.
- **D.** Sleep mid-period (SIGUSR1/2): the period ends at the sleep, and a new one starts after the wake.

## The day's totals and project clicks: `day.sh`

About 1½ minutes, needs `HIDAY_E2E_PROJECT_2`.

- **A.** Clicking a row starts its project.
- **B.** Stop, then play. The clock is the project's day, so it carries on from its total, and play resumes the last project.
- **C.** Clicking another row switches in one request.
- **D.** Clicking the running row stops it.
- **E.** After a relaunch, play still resumes the last project.
- **F.** The organisation's zone is set to one whose day began 30–100 minutes ago, and the running entry is moved back 2 hours. The next refresh splits it, as Electron does at midnight. The zone is restored on exit.

## Tasks: `tasks.sh`

About 40 s. It adds two tasks ("E2E task Alpha" and "E2E task Beta") to the project for the run, and removes them and their entries on exit.

- **A.** A row starts with no task.
- **B.** Choosing a task while running switches to it, so the time so far stays on the old one.
- **C.** A task chosen while stopped is what play starts on.
- **D.** After a relaunch, play resumes the last project's task.

The task line's accessible name is "Task: <name>". `ui.py click-prefix "Task: "` clicks it whatever the task.

## Starting the timer at power-on: `poweron.sh`

While the Rust app is a preview beside Electron, starting the timer at power-on and starting at login are both **off unless switched on**. Both are in the tray's Preferences. With either on by default, both apps would track the same person at once. The script switches power-on start on first.

About 40 s. It simulates a new power-on by changing the remembered boot in `setup-state.json`.

- **A.** Signing in on a fresh install is a first occasion. The timer starts, and a card says so.
- **B.** The card's "Stop timer" stops it.
- **C.** Relaunching in the same power-on and day starts nothing.
- **C′.** A reboot later the same day, after a timer ran, starts nothing: the working day has begun.
- **D.** A new power-on the next morning starts it again.
- **E.** Quitting pauses the timer, so the next power-on starts it again.
- **F.** With the setting switched off (`autoStartTimer: false`), a new power-on starts nothing.

The tray's Preferences → "Start timer when the computer starts" writes that setting.

## The self-hosted server setting: `server.sh`

About 40 s. It runs without `DESKTOP_API_URL`, except in F.

Slint's text field can't be typed into over AT-SPI, and synthetic keystrokes could land in another window. So each address goes into the field the way the app puts one there: the test saves it in `setup-state.json`, relaunches, and then presses Save. Save checks whatever the field holds, through the real validate, probe and save path.

- **A.** The section starts collapsed: "Self-hosted? Change server".
- **B.** Save refuses a plain-http internet address and an unreachable one, and says why.
- **C.** An address where a Hi Day server answers is saved and shown as "Server: host". Sign-in then pairs with that server.
- **D.** The saved address survives a relaunch, and the section opens on its own.
- **E.** "Use the default" undoes it.
- **F.** `DESKTOP_API_URL` locks the setting, and says so.

## The tray menu: `tray.sh`

About 50 s, and it needs a StatusNotifier host (GNOME with the AppIndicator extension). `traymenu.py` reads and clicks the menu over D-Bus (`com.canonical.dbusmenu`), the way a desktop panel does: `traymenu.py <pid> dump` lists it, `traymenu.py <pid> click <label>` clicks an item.

- **Signed out,** it shows only Open Hi Day, Preferences, About and Quit.
- **Signed in,** it shows:
  - Start timer (Stop timer while it runs);
  - Recent projects, most recent first; clicking one starts it, or switches to it;
  - who is signed in, and Sign out…;
  - the web app's pages (dashboard, timesheet, notes), which open at the address the server reports.
- **Preferences** has the power-on auto-start checkbox.

## Reminders and the backlog warning: `reminders.sh`

About 6 minutes. The reminder interval is set to 1 minute straight in the database, because the admin API holds it at 5 or more. The backlog threshold is shortened to 20 s with `HIDAY_BACKLOG_WARNING_MS`.

- **A.** After a minute with nothing tracked, the alert appears ("You're not tracking time", with Electron's wording). Its Start timer starts the timer.
- **B.** Offline with a queued stop, the backlog banner appears after 20 s without an answer from the server, and goes once everything is sent.
- **C.** With delivery set to "notification", a desktop notification comes instead of the alert.
- **D.** Signed out, the last reminder settings heard still remind, with "Open Hi Day and log in to start tracking."

## The updater: `update.sh`

About a minute plus a package build. It needs no backend, and nothing is published. A local web server plays the update channel, and a test-only helper signs builds with a throwaway key it makes for the run.

- **A.** A newer AppImage, signed for its version, is downloaded beside the running one, verified, and offered as "Version 9.9.9 is ready — restart to apply".
- **B.** Restart installs it with one rename and starts the new copy.
- **C.** A signature that doesn't match the file is refused, and nothing is left waiting.
- **D.** An old build signed for its own version, offered as 9.9.9, is refused.

The real channel and key are deliberately unset (`core/src/updater.rs`), so updates are off until the team decides where Rust builds live. `packaging/sign-release.sh` is the release side, for whoever holds the key.

## A work-time limit: `limit.sh`

About 2½ minutes. The organisation's daily limit is set 45 s above what's tracked today, and restored on exit.

- **The stop:** the server stops the timer at the limit.
- **What the person sees:** the "Your timer has stopped" card ("…your organisation allows today…") and one notification. It isn't repeated after OK.
- **The reminder says why:** the "not tracking" reminder that follows leads with "Your timer stopped at HH:MM when you reached your daily work-time limit." It doesn't offer "I was working, keep that time", which only an idle stop gets.

## A timer left running by a crash: `recovery.sh`

About 2½ minutes. Crashes are simulated with SIGKILL. The thresholds are shortened to 5 s before asking and 40 s before ending, using `HIDAY_CRASH_RECOVERY_FLOOR_MS` and `HIDAY_CRASH_RECOVERY_WINDOW_MS`. The real ones are 2 minutes and 1 hour.

- **A.** Back within 5 s: the timer carries on, with no question.
- **B.** Back after about 12 s, the app asks "Hi Day stopped unexpectedly". "No, stop it there" ends the entry at the last sign of life. The app notes that it's alive every 15 s.
- **C.** "Yes, keep tracking" carries the same entry on.
- **D.** Back after more than 40 s, the entry is ended at the last sign of life without asking.
- **E.** An ordinary quit pauses the timer, so there's nothing to ask about.

## Uploading before quitting: `drain.sh`

About 2 minutes. Work is queued with the proxy down: activity in 12 s periods, and offline timer changes. Quit is SIGTERM.

- **A.** Back online at quit: everything goes up before the app exits (about 0.5 s).
- **B.** Still offline: "Uploading data", "Remaining records: N" and "Closing in N…" show, the app gives up after about 5 s, and nothing is lost: it's still queued.
- **C.** Close leaves at once.
- **D.** Nothing waiting: just "Closing Hi Day", which stays up for at least 0.45 s so it never flickers.

The budget is 5 s, or `HIDAY_QUIT_DRAIN_LIMIT_MS`. Every request made while quitting ends by the deadline (`ApiClient::finish_by`), so a hanging server can't hold the app open.

## Projects switched, and capture paused: `notices.sh`

About 2½ minutes.

- **A.** An admin switching Projects off and then on mid-session brings up "Projects are now off" and then "Projects are now on", with Electron's wording. The first status after sign-in never does.
- **B.** Offline, with the last word from the server more than a week old, the banner appears: "Screenshots and app tracking are paused until Hi Day can be reached again. Your timer still works." It goes once the server answers. The week is simulated by backdating `lastContactAt` in the offline cache.

The scripts that change the organisation's settings snapshot them first and put them back exactly on exit (`org-settings.sh`). Deleting a key instead changes behaviour: an absent `projectsEnabled` means Projects off.

## Closing the window: `close.sh`

About 25 s, and it needs a tray host. No backend is needed. The close is the WM_DELETE_WINDOW message a close button sends (`close_window.py`, for windows rendered through X11).

- **A.** Closing asks "Quit Hi Day?". Cancel keeps the window.
- **B.** "Minimise to tray" hides the window, and the app keeps running.
- **C.** "Quit" with "Remember my choice" ticked quits, and remembers it.
- **D.** Next time, closing quits without asking, and the tray offers "Ask before closing again".
- **E.** That item brings the question back.

Without a tray host, closing always quits: a hidden window would be unreachable.

## The compact bar and the square: `views.sh`

About 40 s, and it needs a tray host for the always-on-top step. Size, frame and pinning are read from X11 with `xwininfo` and `xprop`.

- **The full window** is 380×560, framed, and doesn't float.
- **"Switch to compact view"** gives a 360×72 bar, frameless and above other windows. Its play button starts the timer.
- **"Shrink to the smallest bar"** gives a 68×68 square. Its button stops the timer.
- **"Back to the compact bar"** and **"Open full window"** go back up.
- **With "Always on top (compact views)" off in the tray,** the bar no longer floats.
- **A question** (here, closing with nothing remembered) brings the full window back.

Dragging the frameless views (winit's `drag_window`) needs a real pointer, so no script covers it.

## Signing out with unsent changes: `signout-warning.sh`

Covers:

- **Warning while offline:** it lists the running timer that can't be stopped, the timer changes that would be discarded, and the activity that stays for next time.
- **Stay signed in.**
- **After reconnecting:** everything is sent first, with no warning.
- **Sign out anyway:** it does what the warning said.

Drive these tests with the window rendered through X11 (`WAYLAND_DISPLAY=`). On Wayland, a window that opens behind another isn't repainted, so its accessibility tree stays stale until it's visible.

## Screenshots: `screenshots.sh`

Covers:

- **Capturing:** the first shot comes as the timer starts, then one every 8 s (`HIDAY_SCREENSHOT_INTERVAL_MS`). Each is a valid JPEG in storage and recorded in the DB.
- **Outages:** captures wait on disk with their image bytes, and the files are deleted once uploaded.
- **The sign-out warning** counts screenshots separately.
- **Stopping:** no captures after the timer stops.
- **Signing out online** sends everything first.

The script never touches real storage or your real screen:

```bash
# Local S3. It must ignore the empty-body checksum the backend's presigned
# URLs carry (see below), as Wasabi apparently does: Adobe S3Mock does.
docker run -d --name hiday-s3mock -p 127.0.0.1:9090:9090 adobe/s3mock:latest
curl -X PUT http://127.0.0.1:9090/hiday-test        # create the bucket
# A virtual display: the app runs there, so captures hold only its window.
docker run -d --name hiday-xvfb -v /tmp/.X11-unix:/tmp/.X11-unix hiday-rs-focal-xvfb \
  Xvfb :99 -screen 0 1280x800x24 -nolisten tcp
# The backend, with storage overridden (real env vars beat backend/.env):
WASABI_ENDPOINT=http://127.0.0.1:9090 WASABI_REGION=us-east-1 WASABI_BUCKET=hiday-test \
  WASABI_ACCESS_KEY_ID=x WASABI_SECRET_ACCESS_KEY=x pnpm --filter backend start
scripts/e2e/screenshots.sh
```

**Backend finding:** `@aws-sdk/client-s3` 3.1128 adds `x-amz-checksum-crc32` (computed for an empty body) and `x-amz-sdk-checksum-algorithm` to presigned PUT URLs by default. A strict S3 server (SeaweedFS, and as far as I know AWS itself) rejects every real upload with `BadDigest`. This affects the Electron agent equally. The likely fix is `requestChecksumCalculation: 'WHEN_REQUIRED'` in the `S3Client` config (`screenshot-storage.service.ts`).

`HIDAY_DEBUG_SCREENSHOTS=1` logs each capture. With `HIDAY_DEBUG_HTTP=1`, a failed storage PUT logs its status, its query parameter names (never the values) and the error body.

The Wayland portal path, with its one-time grant, needs a person to click GNOME's dialog, so no script covers it.

## URL capture with no real browser: `url-capture.sh`

The Electron agent's scripted mock side-car (`desktop/src/main/url-capture/tests/mock-resolver.mjs`, run with node) drives the whole Rust agent through the pinned resolver protocol. The script covers:

- **Two pages:** the second is caught on the 5 s heartbeat re-read, as for a single-page app.
- **A search phrase:** rejected.
- **An unreadable address bar:** the session is kept.
- **A private window:** stored with no URL or host.
- **A crash:** the watchdog restarts the side-car and capture resumes.

It then checks what reached the backend's `url_sessions`. For the run it sets the org's `appUrlTracking` to `apps_urls`, and removes the key again on exit.

Test hooks:

| Variable | Effect |
| --- | --- |
| `HIDAY_URL_RESOLVER="cmd args"` | Runs that as the side-car, instead of `hiday --resolver`. |
| `HIDAY_DEBUG_URL=1` | Logs session transitions (hosts only, never full URLs) and the side-car's stderr. |

## Website time behind a lock screen: `screenlock.sh`

About 50 s. It uses Electron's mock resolver for one Chrome page, and simulates the lock with `HIDAY_FAKE_LOCK_FILE` ("1" or "0", read every second).

- **Locking** closes the open website session at the lock, and nothing accrues while locked.
- **Unlocking alone** opens nothing. The next activated window does.
- **The stored session** counts only the time before the lock.

The real watcher listens to `ActiveChanged` from the screensaver (`org.gnome.ScreenSaver` or `org.freedesktop.ScreenSaver`) and ignores the same signal from any other sender. It has an ignored unit test that runs on a private bus:

```bash
HIDAY_LOCK_EMITTER=<script that owns org.gnome.ScreenSaver and emits> \
  dbus-run-session -- target/focal/debug/deps/hiday_core-* --ignored screen_lock
```

## The real Linux URL reader on its own: `drive_resolver.py`

```bash
python3 scripts/e2e/drive_resolver.py target/focal/release/hiday 45   # keep a browser in front
```

This runs `hiday --resolver` and sends it a resolve every 2 s. It prints only what it saw: focus events (app names), hosts (never full URLs or titles), and refusal codes such as `no-address-bar` or `address-bar-focused`. Chrome exposes its address bar only when launched with `--force-renderer-accessibility`. The Electron agent's launcher overrides add that flag; the Rust port of those overrides (browser activation) is still to do.
