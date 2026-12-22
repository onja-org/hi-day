---
status: accepted
---

# Android stamps where a timer starts and stops, with no job site reminders

This is the Android side of ADR-0042. When an Organisation turns on `locationTracking`, the Android app sends where the phone was when its timer was started and stopped, using the same contract as the iPhone. The phone holds the tap in the queue for a moment, sends the fix with it if one comes, and sends nothing in between. Job site reminders are left out on Android.

## Decisions

- **Stamps only; no job site reminders on Android.**
  - **What a reminder would need:** on iOS, a location-triggered notification works with "While Using the App". Android's geofences only work with background location ("Allow all the time").
  - **Why that's too much:** "Allow all the time" is a second permission prompt that sends people to Settings. Google Play also requires a declaration, a review and a video for apps that ask for it. For a reminder that never starts or stops a timer, that is too much to ask of people, and it goes against the consent-first position in ADR-0042.
  - **What still works:** the server labels a stamp with the job site that contains it, so entries tracked on Android still get a job site name. Only the "You're at Site A" reminder is missing.
- **"While using the app" permission only.** The app asks for fine and coarse location once, the first time it opens with the setting on. Android then lets the person choose "precise" or "approximate", and either is used. A person who says no isn't asked again. The timer screen's notice then says that location is off for hiday and can be turned on in Settings.
- **Only taps made on hiday's own screen are stamped.**
  - **Why:** Android gives while-in-use location only while one of the app's screens is visible, or while it runs a location foreground service. The notification's and the widget's buttons reach a broadcast receiver, which is neither.
  - **The alternative, and why not:** a foreground service just to take one fix would put another notification up on every tap.
  - **What happens instead:** a tap from those buttons isn't held and goes without a location, at once.
  - **This differs from the iPhone,** whose buttons run in the app and do take one (ADR-0043).
  - **How it knows:** `HidayApp` counts started activities, so a model built by a button, the background sync or a reboot never waits for a fix it can't get.
- **The platform's own location, not Play Services.**
  - **How it takes a fix:** `LocationManagerCompat.getCurrentLocation` uses the fused provider on Android 12 and later, GPS or the network before that. A fix under 30 seconds old with accuracy of 100 m or better is reused.
  - **Why not Play Services:** Play Services' fused client would add a dependency on Google's services for one fix per tap. It would also tie hiday to phones that have them.
- **The hold is six seconds, and the fix gets five.** The rule is ADR-0042's: the tap is written down first, and replay waits for it until its fix is attached or the deadline passes. If no fix comes in time, the tap goes without one.
- **A fix is checked before it's sent.** It must have finite numbers in range and an accuracy between 0 and 5 km (`LocationFix.usable`). The server checks it again, so a bad fix never costs a tap (ADR-0042).

## Consequences

- **A fix is matched to its tap to the millisecond.** The queue file keeps times to the millisecond, but the phone's clock is finer. An exact match never found its tap on a real phone, and every stamp was lost. The unit tests now use a store that goes through the same JSON as the file.
- **A stop and a start within 30 seconds of each other share a fix.** That's the reuse rule above. A person who switches Project on the spot hasn't moved.
- **Indoors, some taps will go without a stamp.** When no provider answers within five seconds, nothing is sent rather than an old position. A fallback to the last known fix of the last minute is a cheap follow-up if this shows up in practice.
- **Trying it on the emulator:** `adb emu geo fix` doesn't reach the providers on recent images. Use test providers instead:
  - first allow `android:mock_location` for `com.android.shell` with `appops`;
  - then `cmd location providers add-test-provider fused`;
  - feed it with `set-test-provider-location` while tapping.
- If job site reminders are wanted on Android later, they are a new decision with their own consent step and Play review, not a change to this one.
