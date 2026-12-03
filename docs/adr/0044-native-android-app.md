---
status: accepted
---

# A native Android app, the iPhone app's design in Kotlin

The Android app follows the iPhone app's design (ADR-0040, ADR-0041) and is written natively in Kotlin with Jetpack Compose, as the team decided for both phones. It talks to the same `/device/*` routes. The backend already treats an `android` Device like an `ios` one: same `mobile` source, and no sweep for going quiet (ADR-0039). So this needed no server change.

## Decisions

- **It lives in `android/` at the repo root, outside the pnpm workspace,** as a plain Gradle project with a version catalogue and a committed wrapper. It builds on Linux, so unlike iOS the whole app can be built, unit-tested and run in an emulator on any machine.
- **The core is the iPhone's, line for line.** The offline queue, the server verdicts, the clock and the saved screen state are plain Kotlin with no Android imports. Their tests are ports of the iPhone's tests and run on the JVM. Network access goes through one injectable function, so no test touches the network.
- **Signing in opens the pairing page in a Custom Tab,** Android's equivalent of `ASWebAuthenticationSession`. It shares the browser's cookies, so someone already logged in only has to approve. As on iOS, the page never redirects back to the app. The app polls, and once the pairing is approved it brings itself to the front, which closes the tab. **The pending pairing is saved to disk,** because Android can kill hiday while the browser is in front: that happened in the emulator. A sign-in approved in the meantime finishes when the person comes back to the app.
- **The session is encrypted with an AES key in the Android Keystore** and kept in the app's private preferences. `security-crypto` is deprecated, so it isn't used.
- **Nothing is backed up or moved to a new phone.** The backup and device-transfer rules exclude everything: the session, the fingerprint, the queue and the saved screen state. A restored phone would otherwise carry another phone's device token and fingerprint. A new phone signs in and pairs itself.
- **The device fingerprint comes from `ANDROID_ID`,** hashed before it leaves the phone. `ANDROID_ID` differs per app signing key and per user, and survives reinstalling the app, so signing in again reuses the phone's Device row, as the iPhone's Keychain id does. It changes on a factory reset, which correctly makes a new Device.
- **Plain http is allowed by the network security config,** because a self-hosted server on the local network must work and Android can't allow cleartext by IP range. The sign-in screen's `ServerAddress` check is the real gate, the same rule as on the desktop and iPhone: https anywhere, http only for this phone and private addresses.
- **Waiting taps are also sent in the background.** iOS can only send them while the app is open. On Android, each tap that couldn't be sent schedules a WorkManager job that runs once there's a connection, even with hiday closed. It uses the same model and so the same queue as the screen (`TimerHub`), so a tap is never sent twice by two queues.
- **"Still running" reminders are WorkManager jobs,** one every two hours of running, up to twelve, replaced when the timer starts again and withdrawn when it stops. Unlike exact alarms they need no special permission, and they survive a reboot. Notification permission is asked after the first tap is recorded and sent, as on iOS. **The cost:** WorkManager runs only in Doze's maintenance windows, so on a phone left idle a reminder can arrive well after its two hours. That phone is exactly the one with a forgotten timer. Moving the reminders to `AlarmManager.setAndAllowWhileIdle` fixes this: it is inexact, needs no permission, and the model already reschedules whenever it's built, which covers a reboot. That change belongs with the ongoing notification below.
- **minSdk 26 (Android 8),** for `java.time`, notification channels and adaptive icons. targetSdk 36.

## Not handled yet

- **Location stamps and job site reminders (ADR-0042).** The queue already carries a location and the hold for one, and its tests cover that. Taking a fix needs Play Services' fused location, which belongs in its own change.
- **The timer outside the app (ADR-0043).** On Android this should be an ordinary ongoing notification with a self-counting chronometer and a Stop action, plus a home-screen widget. It shouldn't be a foreground service: a twelve-hour timer fits badly with Android 14's service types, and the server owns the timer anyway. Both would go through `TimerHub`.
- **Adding and editing time by hand,** as on iOS.
- **Release signing and the Play Store.** Release builds aren't shrunk yet. kotlinx.serialization and WorkManager need their keep rules checked on a real release build first.
