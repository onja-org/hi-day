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

## The timer outside the app

While this phone's timer runs, an ongoing notification shows the Project, a clock and Stop. The home-screen widget shows the same, with today's total, plus Start when no choice is needed. Add it from the account menu or by long-pressing the home screen. Both buttons go through the same queue as the timer screen, so they work with no signal and with hiday closed.

To try the "still running" reminders without waiting hours, build with each hour as a minute:

```sh
./gradlew :app:assembleDebug -Phiday.reminderHourSeconds=60
adb shell dumpsys alarm | grep -A3 io.hiday.app   # the next reminder's alarm
```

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
| `timer/` | `TimerModel` (the screen's state), `TimerHub` (one model per process), the button actions, the reminders, and the background sync. |
| `glance/` | The timer outside the app: the ongoing notification, the home-screen widget and their buttons (ADR-0045). |
| `location/` | One fix for each tap made on hiday's screen, when the organisation records locations (ADR-0046). |
| `signin/` | Pairing. |
| `storage/` | The session, encrypted with a Keystore key. |
| `ui/` | The Compose screens, drawn in the desktop app's design: its palette, its three fonts (`res/font`, converted from `frontend/src/app/fonts`) and its parts (`Brand.kt`). Light is the desktop exactly; dark follows the phone's setting and turns the page to Ink, keeping the Sun title bar (`HidayColours` in `Theme.kt`). The app calls itself Hi Day, as the desktop does. |

## Releasing to Google Play

Google Play gets a signed App Bundle (`.aab`). It is signed with the **upload key**. Play App Signing then re-signs it with Google's own key for phones, so a lost upload key can be replaced (from Play Console), but not quickly.

The upload key is not in the repo. Its details are in a properties file:

```properties
storeFile=/home/you/keys/hiday-upload.jks
storePassword=…
keyAlias=hiday-upload
keyPassword=…
```

The build looks for that file in this order:

1. `-Phiday.uploadKey=<file>`
2. the `HIDAY_UPLOAD_KEY` environment variable
3. `~/keys/hiday-upload.properties`

Without one, release builds come out unsigned. Keep the `.jks` and its password backed up outside this computer.

For each release:

1. Raise `versionCode` in `app/build.gradle.kts`. Play refuses a number it has seen before. Set `versionName` to what people should see.
2. Build and check the bundle:

   ```sh
   ./gradlew :app:testReleaseUnitTest :app:bundleRelease
   keytool -printcert -jarfile app/build/outputs/bundle/release/app-release.aab   # Owner: CN=Hi Day Android upload key
   ```

3. Upload `app/build/outputs/bundle/release/app-release.aab` in Play Console, under **Test and release → Production** (or a testing track first), as a new release.

Release builds talk to `https://api.hiday.io`, the same server as the desktop app.

## What a phone can't do

As on iOS, the following stay desktop-only: window and URL tracking, screenshots, activity levels and idle detection. Time tracked here is recorded with source `mobile`. The organisation's **Allowed apps** setting applies to it.

## Roadmap

- [x] Pairing sign-in, Projects/Tasks, start/switch/stop, Play resumes the last Project and Task, today's totals and entries, disclosure and Allowed apps notices, "still running" reminders, heartbeat.
- [x] Offline: taps are written down before they're sent and sync with their real times. The screen opens from its last saved state, and waiting taps are sent in the background once there's a connection (ADR-0041, ADR-0044).
- [x] An ongoing notification with a self-counting clock and Stop, and a home-screen widget with Start and Stop. Reminders go off while the phone dozes, and come back after a reboot (ADR-0045).
- [x] Location stamps where the timer is started and stopped, with "while using the app" permission. Job site reminders are left out on Android: they would need background location (ADR-0042, ADR-0046).
- [ ] Adding and editing time by hand.
- [x] Release signing with an upload key and Play App Signing (see [Releasing to Google Play](#releasing-to-google-play)).
- [ ] On the Play Store.
