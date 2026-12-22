---
status: accepted
---

# Phone timers: their own source, and they run until stopped

hiday is getting native iOS and Android apps. They pair the same way the desktop app does (ADR-0009) and track time through the same `/device/*` routes, so a phone is a Device with platform `ios` or `android`.

Every hour the server closes any Device's running timer if that Device hasn't sent a heartbeat for 30 minutes, ending it at the last heartbeat (`closeEntriesFromDevicesThatWentAway`). On a computer, silence means the machine was switched off or crashed. On a phone it means nothing: iOS and Android suspend an app soon after it leaves the screen, so a phone goes quiet the moment it is pocketed while its person is still working. Left as it was, every phone timer would be cut back to roughly when the app was last open.

## Decisions

- **The abandoned-timer sweep skips `ios` and `android` Devices.** Their timers run until somebody stops them, from the phone, the web or the desktop. Desktop Devices and browsers are swept exactly as before.
- **The phone app reminds its person instead.** While a timer runs, the app schedules local "still working?" notifications on the phone itself, so it needs no server push and works offline.
- **A phone's time is recorded with source `mobile`, not `agent`.** The `/device/*` routes are shared, so they used to stamp every timer `agent` (the desktop app). That made Allowed apps wrong both ways: `desktop_only` let phones track, and `mobile_only` refused them. `DeviceSessionGuard` now reads the Device's platform, and `timerSourceFor` turns `ios`/`android` into `mobile`. `desktop_only` allows only `agent`, `mobile_only` only `mobile`, and the timesheet's source filter gains "Mobile app".
- **Nothing else changes.** The hourly day-boundary split still cuts a long phone timer at the organisation's midnight, and daily limits, the web timesheet and managers' edits apply the same as for any other entry.

## Consequences

- A forgotten phone timer keeps counting until it is stopped or corrected on the timesheet. The reminders are what stand between that and unworked time being recorded.
