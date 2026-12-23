# Rust agent ↔ Electron parity

This file tracks which Electron desktop changes the Rust agent has caught up with. It was last checked on 2026-12-22, against origin/main `4f6f1c6b`, and is updated as each group lands. The previous sync point was `674967fe`, and the Rust branch merged main on 2026-11-11.

Status values: **done** (ported, or Rust does the same by construction) · **todo** (still to do) · **partial** · **n/a** · **blocked** (needs something we can't do from here).

Each row names Electron's spec files. Port their cases as Rust unit tests along with the change.

This file only covers Electron's changes from the first sync point on. On 2026-12-23 the whole Electron app was audited feature by feature against the Rust one. That audit found gaps from before tracking began (the `hiday://` link and the window coming forward, both since done; the idle prompt's explanation, updates on Windows and macOS, switching people over) and several bugs. They are listed, sized and ordered in [`completion-plan.md`](completion-plan.md).

## Timer correctness and lost time

| Electron | What | Rust |
|---|---|---|
| 9d26a2a4 (#238) | **Idle stops:** an idle stop is dated `max(input stopped, entry start)`. Immediate stops name their entry, with one retry without the id on a 400. The backend now refuses an unnamed stop dated before its entry's start with a 409. | **done** (`aa0b201d`). The idle and sleep holds are clamped too. |
| 349d021d | **Entries started offline:** a stop names the start's `localEntryId` and is renamed once the start lands. A refused start takes its stops with it. A stop whose start is gone is dropped. | **done** (`aa0b201d`) |
| 5b186d67 | **Late start answers:** a start's answer only counts as running if that start is still the running entry. | **done** (`aa0b201d`) |
| 75846fa8 | **Stale status:** a status answer older than the device's last action is ignored. | **done** (`aa0b201d`): every running-entry write counts. |
| 349d021d | **Refusals:** every refusal is reported exactly once. The notice lists each refusal with date and time and offers "Resume timer". | **done**: one sink (`aa0b201d`) feeds Electron's dialog (`pending::refused_notice`). Each refusal is listed with its date and time, "Your timer is stopped." and "Resume timer" appear when nothing runs, and it is surfaced. `scripts/e2e/refusal.sh` drives a real 30-day refusal. |
| 349d021d | **Auto-subtract notice:** the "Timer stopped… idle time was not counted" notice stays until dismissed and raises the window. | **done** (`show_stopped_notice`, fc9c9b09): the banner stays until dismissed or the timer runs again, and it calls `get_attention`. The auto-stop text now ends "; the idle time was not counted." as Electron's does. |
| fc722ba9 | **Server clock:** the offset is taken from the midpoint of `GET current` and persisted. It is used for every stamp, `running_seen_at` included. | **done** (`e06b0a27`) |
| 349d021d, 5e8d009a | **Sleep:** the entry stays open through sleep (`timerRunning` hold). On wake it carries on under the idle threshold, or under 2 min with handling off; otherwise it ends at the sleep with a named stop. A repeated signal within 5 s is ignored. | **done** (`4a19b246`, plus fixes). A status read before the wake settles keeps the local entry, and the midnight split waits. |
| ed627441, 5e8d009a | **Stop `reason`:** sent on every stop or pause Hi Day makes (`idle`, `sleep`, `shutdown`, `app_quit`, `app_update`, `app_closed_unexpectedly`) and kept on queued stops. | **done** (`aa0b201d`). An old server's 400 drops `reason` first, then `entryId`. |
| ed627441 | **Reminder after Hi Day's stops:** the not-tracking reminder now also follows Hi Day's own stops and leads with why ("Your timer stopped at HH:MM because…"). `last-stop.json` keeps the stop. After an idle stop it offers "I was working, keep that time". | **done**: same file and wording. Limits and allowed apps are recorded where the app hears of them. |
| 5e8d009a | **Update restart:** an update restart keeps the entry open and writes `pendingAppStop`. The next launch says why it stopped (update, shutdown or crash). | **done**. `pendingAppStop` has Electron's shape in `setup-state.json`. The notice is the transient banner. |
| 5e8d009a | **Auto-start gates:** no auto-start on a day a timer already ran. An `id:` boot reading against an `at:` one isn't a new boot. Any recovered timer blocks auto-start. | **done**. `lastTimerRunDay` is written from the status, whoever started the timer, but not from a status read before a sleep is settled. Inherited from Electron: a timer recovered at launch blocks auto-start for the whole run, even days later across suspends. |
| 15da4657 | **Crash handler:** it leaves the timer for crash recovery. | done: nothing pauses on a panic. |
| 1d4f3361 | **Switch:** a switch that starts new tracking checks work-time limits (backend). | done: a 403 shows and changes nothing. |
| c2617d35 | **Edited start:** a running entry's start edited on the web is followed. | done: every status poll replaces the entry. |

## Anti-fraud

| Electron | What | Rust |
|---|---|---|
| 07be1229, 322df23c | **Sealed queue:** the offline queue is sealed (encrypted). A plain file that appears later is set aside. With no keyring it stays plain until a launch that can seal. | **done** (`sealer`, `pending`): ChaCha20-Poly1305 (ring) with a 32-byte key kept in the OS keyring, one key per data directory. File names follow Electron (`.json`, `.dat`, `.sealed` marker). A keyring that can't answer leaves the run plain. Electron's `.dat` (safeStorage) can't be opened here, so a migrated install carries over only a plain queue. The e2e scripts that read the queue set the dev-only `HIDAY_PLAIN_QUEUE`. |
| 07be1229 | **Installed builds ignore dev overrides:** intervals, simulate-offline, API URL. | **done** (`dev_env`), decided at build time: a release ignores them unless built with `--features dev-overrides`, which the e2e runs use. Ignored ones are named in the log. The logging-only `HIDAY_DEBUG_*` switches stay on; `HIDAY_DEBUG_POWER`'s fake sleep signals are gated. |

## Uploads and getting attention

| Electron | What | Rust |
|---|---|---|
| db97ba6c (#234) | **Backlog warning:** it never appears while the timer runs; it's checked when the timer stops. It shows in the window only, with a count. On quit it says "Saved for next time", except for power-event quits. Product decision 2026-12-07. | **partial** (`c6179dfb`). The warning is a banner only; Electron's focused-window dialog isn't ported (completion-plan 1.12). |
| db97ba6c | **Getting attention:** if the window is focused, nothing. Input in the last 60 s gives a notification. Otherwise the window is raised. Covers limit stops, the idle question, notices and the Projects banner. | **partial** (`get_attention`): the decision (focused, recent input, raise) is ported, but "raise" only shows the window. Nothing focuses or brings it forward, so a prompt can stay behind other windows (completion-plan 1.1). Stop notices are a banner kept until dismissed. A failed or blocked timer action surfaces as "Hi Day couldn't do that" (`show_tracking_error`). The reminder alert still always raises, as Electron's does. A click on the notification opens the window on Linux. On Windows (toasts take no action through notify-rust) and macOS (no delegate yet) it doesn't. |
| 7f67bdf0 | **Failed update download:** it must not crash-loop. | done: `Result` on its own thread. Small gap: no manual-download fallback. |

## Robustness

| Electron | What | Rust |
|---|---|---|
| 121f6e51 | **Corrupt databases:** a corrupt queue or URL database is deleted and recreated. Any other failure to open the URL database turns URL capture off until the next sign-in. | **done**: a corrupt file is started afresh, and a URL capture that can't start stays off until the next sign-in. |
| (Rust-only) | **Failed deletes:** a failed DELETE or `mark_synced` must stop draining. | **done**: the drain and the URL sync stop. |
| 121f6e51, 397087d9 | **Crash relaunch:** relaunch on a crash, at most 3 in 60 s, then the "Hi Day keeps closing unexpectedly" dialog. | **done** (`crash`): any panic, on any thread, relaunches once per process, using Electron's `crash-relaunch-history.json` and `$APPIMAGE` when set. The new copy waits up to 10 s for the lock. A fourth crash in a minute starts a `--crash-loop` copy that shows Electron's dialog, where "Try again" clears the history. Panics caught on purpose (the launcher sweep) are left alone. |
| 32348699 | **X11 connection loss:** a lost X11 connection marks the window source down. | **done**: BadWindow (one request's error) is still just "nothing read". A broken connection marks the X11 source Down, logs once and stops reading, and health reads the state on each tick. Checked against a real Xvfb that the test kills (`os::tests::x11_connection_loss_marks_the_source_down`). |
| 349d021d | **Timer log:** `logs/timer.log` with JSON lines, rotated at 1 MB. | **done** (`timer_log`): `logs/timer.log` holds JSON lines with ids and times only, rotated to `.1` at 1 MB. It records launch, relaunch, quit, sleep, wake, shutdown, settled holds, auto-start, and queued, sent, named and dropped ops. An undecided send that repeats is logged once. |

## Website (URL) capture

| Electron | What | Rust |
|---|---|---|
| 926b6e7b | **Address bars only on the clock:** no address bar is read while the timer is stopped. A reading that lands after a stop is dropped. Starting the timer reads the front window at once. | **done** (`ed848665`) |
| f088a0ca | **Bus retries:** the side-car keeps retrying the accessibility bus every 30 s and sends a fresh `ready`. It starts `at-spi-bus-launcher` when there's none. | **done**: three start-up attempts, then one every 30 s (2 s after starting the launcher). A failure is reported only when its reason changes. |
| f088a0ca | **Devices page diagnosis:** the on-machine diagnosis for the Devices page is capped at 500 characters. | **done** (`url::a11y_diagnosis`): Electron's headlines and fact line, with dpkg looked up for `hiday-rs`. The abstract-socket and stdio-bridge cases don't apply, since zbus opens abstract sockets itself. |
| f088a0ca | **Abstract bus on 20.04:** reaching an abstract-socket bus on Ubuntu 20.04. | n/a: zbus handles it. Needs a live check on a real 20.04 session. |
| 385f00f6 | **Offline cutoff:** URL capture stops at the 7-day offline cutoff. | done: every loop polls `capture_trusted()`. |
| b29df924 | **Resolver restarts:** the resolver survives stop and start all day. | done: a new manager each time; the backoff thread's orphan race is closed. |
| 6bed79ac | **node:sqlite store** | n/a |
| 308cee54 | **Windows publish folder:** empty it before publishing. | n/a: build-windows.sh copies the JSON files itself. |

## Screenshots, input, display

| Electron | What | Rust |
|---|---|---|
| ef106470 | **Wayland grant:** no screenshot while locked (logind `LockedHint` plus both ScreenSaver interfaces). One token per screen setup, dropped after 3 rejections in a row. The banner is re-checked when the screens change. | **done** (`screen`, `screencast`): no Wayland capture while locked (all three sources at once, a 1 s cap each). Tokens are stored under `waylandScreenCastTokens` per setup, and the old single token answers until the first save. The banner is re-checked on `MonitorsChanged`. Not tried by hand: grant, then close the lid, reopen it, and capture silently. That needs a person at an unlocked screen. |
| 56764730 | **Screen setup key:** from GNOME `DisplayConfig` (maker, model, serial), falling back to names and sizes. | partial: per-setup on GNOME. Elsewhere (KDE's portal can restore too) every screen setup shares one `default` key, because this agent has no list of screen names and sizes to fall back on, as Electron does. |
| b77cffab | **Input counts:** keystrokes, clicks and mouse travel per activity period. A period not fully counted sends null. | **done** (`input`): Electron's `InputCounter` is ported, as is null for any period not counted throughout. On X11 the hook is XInput2 raw events, with a held key counted once, wheel steps not counted as clicks, and travel in pixels from the pointer's position. Checked with Xvfb and xdotool: 3 keys, 2 clicks, 500 px, exactly (`input::tests::x11_hook_counts_real_input`). Wayland gives null (not available), as in Electron. A count that wasn't taken is left out of the sample. An older server's 400 is retried without the counts, so the percentages still go (tested against a fake server). macOS uses a listen-only `CGEventTap`, with Accessibility and Electron's banner; checked on a Mac with synthetic events (`counts_this_macs_input`: 1 key, 12 px). Windows uses low-level hooks (`SetWindowsHookEx`), compiled but not yet run on Windows. |
| 90fb5bf8 | **Scale changes:** the window stays usable after a screen-scale change. | check by hand: winit may already handle it. |

## Backend contract

The current backend refuses none of Rust's request shapes. Things to know:

- **Unnamed stops:** see #238 above.
- **Inactive membership:** a device session whose membership is no longer active gets a 401, and Rust signs out.
- **Org choice at pairing (9c0a212d):** this happens in the browser, so the device flow is unchanged.
- **App-event runs (9ef29760):** `sampleCount` on app-events is optional and lets a client send about 10× fewer rows. Electron doesn't send it either.
- **Clock-ahead stops (2cde7b47):** a device stop dated in the future is now clamped to now.
- **Old self-hosted servers:** these answer 400 (`forbidNonWhitelisted`) to any new field. Every new field needs a strip-and-retry, like `send_stop`'s.

## Blocked here

- Porting the Windows URL reader to Rust: it needs a real Windows machine with Chrome and Edge.
- Real-machine Windows and macOS testing: `testing-windows-mac.md`.
- Mac signing, where builds are hosted, the updater key and channel, and the Slint licence choice.
