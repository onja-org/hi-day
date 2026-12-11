---
status: accepted
---

# Android's timer outside the app: an ongoing notification, a widget, and reminders on alarms

This is the Android side of ADR-0043. The running timer shows in an ongoing notification and in a home-screen widget, and both have Stop. The widget also has Start. Like the iPhone, the design rests on three rules from ADR-0043:
- a button is just another tap, through the same queue;
- there is one model per process (`TimerHub`);
- the surfaces draw from a small `TimerGlance` and never hold a credential.

The "still running" reminders move from WorkManager to alarms, which ADR-0044 had said they should.

## Decisions

- **The notification is an ordinary ongoing notification, not a foreground service.**
  - **What it shows:** the Project's name, a clock the system counts by itself (`setUsesChronometer`), and Stop.
  - **Why not a foreground service:** the server owns the timer, so nothing has to keep running on the phone. A twelve-hour foreground service fits badly with Android 14's service types.
  - **Its channel is default importance with no sound or vibration.** A low-importance channel would put it under "Silent", which Android hides from the Lock Screen and folds away in the shade. On the Lock Screen it shows the Project's name, for the same reason as on the iPhone. Stop works there without unlocking; the emulator confirmed both.
- **It follows the iPhone's rules for a Live Activity (`OngoingPlan`).**
  - It is posted when this phone's timer starts and withdrawn when it stops.
  - Android 14 lets people swipe an ongoing notification away. One swiped away isn't put back for that run; the next run gets a new one.
  - A reboot or an app update removes it without the person doing anything, so then it comes back.
  - Start times within 10 seconds of each other count as the same run, as on iOS.
- **The widget is a classic `AppWidgetProvider` with RemoteViews, not Jetpack Glance.**
  - **Why RemoteViews:** Glance has no clock that counts by itself. RemoteViews' `Chronometer` does, so the widget redraws only for a real change: a start, a stop, a different label, or today's total moving by 30 seconds or more.
  - **What it reads:** it draws from the glance file only. It never builds a model or uses the network.
  - **After a reboot:** a chronometer counts from time since boot, so its starting point is worked out again from the glance every time it's drawn, including after a reboot.
  - **At the day's end:** an alarm with a ten-minute window redraws it when the organisation's day ends, so yesterday's total doesn't keep showing.
  - **Adding it:** the account menu has "Add widget to home screen", which asks the launcher to place it.
- **The buttons are broadcasts to the app's own unexported receiver.**
  - The receiver takes the signed-in person's model from `TimerHub`, building it from the saved session if hiday was closed.
  - It records the tap and tries to send it, the same as on the timer screen (`TimerActions`). Start is offered only when no choice is needed, enforced in the model.
  - **Process killed mid-send:** every recorded tap now schedules the background sync before it is sent. If Android ends the process mid-send, the tap still goes out once there's a connection.
- **Times on the surfaces are on the phone's clock.**
  - The queue and the model work on the server's clock. Chronometers and alarms count by the phone's.
  - So the glance and the reminders move the server's times by the offset the model measured at the last `/current`.
- **The reminders are `setAndAllowWhileIdle` alarms, stepped towards each reminder.**
  - **Why not WorkManager:** WorkManager waits for Doze's maintenance windows. Alarms go off while the phone dozes, which is when a timer gets forgotten.
  - **Why step:** Android gives an inexact alarm a window of three quarters of its delay. A reminder set twelve hours ahead could arrive nine hours late, and the emulator showed this window on every alarm.
  - **How it steps:** only one alarm is set at a time. Each wake is set early enough that even its latest possible time is before the next reminder. Within ten minutes of the reminder, the alarm is set for the reminder itself, so it is at most about seven minutes late. That takes about five wakes per reminder (`ReminderSchedule`).
  - **No permission:** exact alarms need a permission that hiday shouldn't ask for.
  - **Checked in forced Doze:** with each hour a minute, the reminders still arrived on time while the emulator was forced into deep idle. The wakes went off at the end of their windows, which the stepping allows for.
- **A due reminder becomes the timer's notification.**
  - **The problem:** Android bundles two notifications from one app, and a bundled one's Stop is two taps away.
  - **What happens:** when the timer's notification is showing, the reminder posts it again with "Running for 2 hours. Still working?" on the reminders' channel, so it alerts. One notification then carries both, with Stop showing.
  - **If it was swiped away:** the reminder is posted on its own, and also has Stop.
- **A reboot or an update rebuilds the model (`BootReceiver`).**
  - A reboot clears alarms and notifications, and the phone with a forgotten timer is the one nobody opens hiday on.
  - On `BOOT_COMPLETED` and `MY_PACKAGE_REPLACED` the receiver builds the signed-in person's model from its saved state, with no network. That sets the reminders again, puts the notification back and redraws the widget.
- **A signed-out phone shows nothing of the person.**
  - On sign-out, or when the server says the phone was signed out, the glance file is deleted, the notification and reminders are withdrawn, and the widget says to sign in.
  - The model passes on the server's "signed out" answer to the app wherever the model is built. A button, the background sync or a reboot can be the first to hear it.

## Consequences

- **Stops made elsewhere arrive late**, as on iOS. Stops from the web, the desktop or a limit reach the notification and the widget only when the app next runs, because the backend sends no push. A periodic background refresh while a timer runs is cheap on Android and is the follow-up if this matters in practice.
- **The widget's clocks count in the system's format:** `47:12` under an hour, `3:07:12` above. The app always shows `0:47:12`.
- **Android 16's promoted "Live Updates"** would put the timer in the status bar chip with Stop always visible. They need API 36.1 and their own permission, so they are left for later.
- **Trying the reminders out:** a debug build with `-Phiday.reminderHourSeconds=60` makes each "hour" a minute. The point at which an alarm stops stepping and is set for the reminder itself scales with the hour, so the stepping shows in that build too.
- **The server's clock offset isn't saved.** A model built with the app closed (a button, the background sync, a reboot) assumes no offset until its next read of `/current`. On a phone that sets its clock from the network the error is a second or two. Saving the offset in the snapshot would remove it.
