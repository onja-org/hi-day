# hiday for Android

This is the native Android app, written in Kotlin with Jetpack Compose, for Android 8 and later. Like the [iPhone app](../ios/README.md), it is a timer client:
- It signs in by device pairing.
- It lists your Projects and Tasks.
- It starts, switches and stops the timer through the same `/device/*` routes as the desktop app. `desktop/src/main/api-client.ts` is the contract.

The server owns the timer (ADR-0006). Every tap is written down before it is sent, so start and stop work with no signal (ADR-0041). ADR-0044 has the Android-specific decisions.

It is **not** part of the pnpm workspace: no Node, no turbo.

## Build and test

You need a JDK 17 or newer and the Android SDK (platform 36). Android Studio provides both. Open the `android/` folder in it, or from a terminal:

```sh
cd android
echo "sdk.dir=$HOME/Android/Sdk" > local.properties   # once; gitignored
./gradlew :app:testDebugUnitTest    # the unit tests, on the JVM
./gradlew :app:assembleDebug        # app/build/outputs/apk/debug/app-debug.apk
```

If `java` isn't on your PATH, Android Studio's own JDK works:
`JAVA_HOME=/opt/android-studio/jbr` (Linux) or `JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"` (macOS).

The unit tests cover:
- the offline queue, ported test for test from `ios/HidayTests`;
- the server verdicts, the clock and JSON decoding;
- the timer model, both offline and against a fake server.

## Run it against your local backend

Debug builds default to `http://localhost:3001`. Start the backend (port 3001) and the frontend (port 3000) as usual. Then let the emulator, or a phone plugged in over USB, reach them on its own `localhost`:

```sh
adb reverse tcp:3001 tcp:3001   # the API
adb reverse tcp:3000 tcp:3000   # the web app, which sign-in opens
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

`adb reverse` keeps `FRONTEND_URL=http://localhost:3000` working inside the phone's browser, so the backend's `.env` needs no change. Release builds default to `https://api.hiday.io`. The sign-in screen's **Self-hosted server** field overrides either one. Plain `http://` is accepted only for localhost and private network addresses.

## How signing in works

1. The app asks `POST /device-pairing` for a code (platform `android`).
2. It opens the web app's `/link-device?code=…` page in a Custom Tab. The tab shares the browser's cookies. The person logs in there, including two-step login, and approves.
3. The app polls `GET /device-pairing/:code/status` until it gets this phone's device token. It then brings itself back to the front, which closes the tab, and keeps the token encrypted with a Keystore key.

The pending code is saved to disk, so a sign-in finishes even if Android kills hiday while the browser is open. The phone appears on the web's Devices page, and an admin can sign it out from there.

## Where things are

| | |
|---|---|
| `net/` | The API client and the wire models. |
| `offline/` | The write-first queue (`TimerQueue`), the server verdicts, the saved screen state. |
| `timer/` | `TimerModel` (the screen's state), `TimerHub` (one model per process), the reminders, and the background sync. |
| `signin/` | Pairing. |
| `storage/` | The session, encrypted with a Keystore key. |
| `ui/` | The Compose screens. |

## What a phone can't do

As on iOS, the following stay desktop-only: window and URL tracking, screenshots, activity levels and idle detection. Time tracked here is recorded with source `mobile`. The organisation's **Allowed apps** setting applies to it.

## Roadmap

- [x] Pairing sign-in, Projects/Tasks, start/switch/stop, Play resumes the last Project and Task, today's totals and entries, disclosure and Allowed apps notices, "still running" reminders, heartbeat.
- [x] Offline: taps are written down before they're sent and sync with their real times. The screen opens from its last saved state, and waiting taps are sent in the background once there's a connection (ADR-0041, ADR-0044).
- [ ] An ongoing notification with a self-counting clock and Stop, and a home-screen widget (the Android side of ADR-0043).
- [ ] Location stamps and job site reminders (ADR-0042).
- [ ] Adding and editing time by hand.
- [ ] Release signing and the Play Store.
