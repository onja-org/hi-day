# hiday for iOS

The native iPhone app (Swift, SwiftUI, iOS 17+). It is a timer client: it signs
in by device pairing, lists your Projects and Tasks, and starts, switches and
stops the timer through the same `/device/*` routes as the desktop
app (`desktop/src/main/api-client.ts` is the contract). The server owns the
timer (ADR-0006), so the app never counts in the background — it redraws from
the server's last answer whenever it's opened. See ADR-0040 for the design.

It is **not** part of the pnpm workspace. No Node, no turbo.

## Build and run (macOS)

```sh
brew install xcodegen
cd ios
xcodegen            # writes Hiday.xcodeproj from project.yml (gitignored)
open Hiday.xcodeproj
```

Run the **Hiday** scheme on an iPhone simulator. Re-run `xcodegen` after
pulling, or after adding or removing a Swift file. Never edit the generated
project; change `project.yml` instead.

Tests: ⌘U in Xcode, or

```sh
xcodebuild test -project Hiday.xcodeproj -scheme Hiday \
  -destination 'platform=iOS Simulator,name=iPhone 16'
```

### Targets

- **Hiday**: the app, from `Hiday/` and `Shared/`.
- **HidayWidgets**: the widget extension (the widget and the Live
  Activity), from `HidayWidgets/` and `Shared/`. It reads only the
  `TimerGlance` the app writes into the `group.io.hiday.app` App Group, and
  its buttons run in the app (`Shared/TimerIntents.swift`).
- **HidayTests**: the unit tests.

### Which server it talks to

- **Debug** builds default to `http://localhost:3001`, which the simulator
  reaches as the Mac's own backend. Start the backend and frontend as usual.
- **Release** builds default to `https://api.hiday.io`.
- The sign-in screen's **Self-hosted server** field overrides either. Plain
  `http://` is accepted only for localhost and private network addresses.

### Running on a real iPhone

Set `DEVELOPMENT_TEAM` in `project.yml` to your Apple Developer team ID, re-run
`xcodegen` (automatic signing registers the App Group and the widget's
bundle id), plug the phone in and pick it as the run destination. A phone
can't reach the Mac's `localhost`. Use the Mac's LAN address instead
(e.g. `http://192.168.1.20:3001`), with the backend listening on all
interfaces. The frontend's `FRONTEND_URL` must also be reachable from the
phone, because sign-in opens it.

## How signing in works

1. The app asks `POST /device-pairing` for a code (platform `ios`).
2. It opens the web app's `/link-device?code=…` page in a secure in-app
   browser that shares Safari's cookies. The person logs in there, including
   two-step login, and approves.
3. The app polls `GET /device-pairing/:code/status` until it gets this phone's
   device token, closes the browser, and keeps the token in the Keychain.

The phone never handles a password. It appears on the web's Devices page, and
an admin can sign it out from there.

## Links into the web app

Open every web page through `WebAppLink`. It adds `?source=ios-app`, which
makes the web app hide billing, prices and trial banners for that browser
session. Apple doesn't let an app lead people to a payment outside In-App
Purchase.

## What a phone can't do

iOS doesn't let an app see other apps, take screenshots of the screen, or
read keyboard and mouse activity, so window/URL tracking, screenshots,
activity levels and idle detection are desktop-only. Time tracked here is
recorded with source `mobile`. The organisation's **Allowed apps** setting
applies to it.

## Roadmap

- [x] Pairing sign-in, Projects/Tasks, start/switch/stop (Play resumes the last
      Project, like the desktop — a device "pause" is a stop), today's
      totals and entries, disclosure notice, Allowed apps notice, "still
      running" reminders, heartbeat.
- [x] Offline: start/stop work with no signal, are written down before
      they're sent, and sync with their real times later; the screen opens
      from its last saved state (ADR-0041).
- [x] Live Activity on the Lock Screen and in the Dynamic Island, and a
      home-screen / Lock Screen widget, with Stop (and Start on the widget)
      going through the same queue (ADR-0043).
- [ ] Adding and editing time by hand (needs new `/device/*` routes).
- [x] Location (when the organisation turns it on): where the phone was at
      each start and stop, and job site arrival/departure reminders that
      never start or stop a timer themselves (ADR-0042; needs the backend
      and web half of it deployed).
