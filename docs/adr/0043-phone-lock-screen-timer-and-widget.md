---
status: accepted
---

# The phone's timer on the Lock Screen and in a widget, with taps that go through the queue

The iPhone app (ADR-0040) is only useful when it's open. People mostly want to glance at the running timer or stop it, so it now also shows as a Live Activity on the Lock Screen and in the Dynamic Island, and as a home-screen and Lock Screen widget. Both have Stop, and the home-screen widget has Start.

## Decisions

- **A button is just another tap.** Stop and Start are `LiveActivityIntent`s, which iOS runs in the app's own process, launching it in the background if it isn't running. They go through the same write-first queue as the timer screen (ADR-0041): recorded, then sent. With no signal they wait like any other tap, and a location is taken if the organisation records one (ADR-0042). The widget extension compiles the intents only so it can show the buttons, and its copy does nothing.
- **One model per process.** A second `TimerModel` would mean a second queue writing the same file, and a tap could be lost between them. `TimerHub` holds the signed-in person's model. The timer screen and the buttons both ask it, and a button pressed with the app closed builds the model from the saved session.
- **A button only sends its tap.** iOS gives an intent little time, so a button records the tap and tries to send it, but doesn't re-read the screen. The next time the app opens it reads everything as usual.
- **The widget never holds a credential.** The app writes a small `TimerGlance` into the App Group: the running Project's name and colour, when it started, and today's total. The extension reads only that. The queue, the snapshot and the device token stay in the app's own storage, and the glance is deleted at sign-out.
- **Clocks count by themselves.** Everything that moves is a date that iOS counts from on its own, so the app doesn't update anything every second, and the widget stays right while the app is suspended. The widget adds a timeline entry at the organisation's day end, so yesterday's total never shows in the morning. Widget reloads are budgeted, so the app redraws only for a real change: a start, a stop, a different label, or today's total moving by 30 seconds or more. It doesn't redraw for each 15-second poll.
- **Start is offered only when no choice is needed.** That means picking the last Project back up, or a plain start when Projects are off. It's the same rule as the screen's Play button, and it's enforced in the model, not only hidden in the widget. With no Project tracked yet, or when the organisation allows the desktop only (`desktop_only`), the widget says to open hiday.
- **One Live Activity per run, never forced back.** It is started when this phone's timer starts and ended when it stops. If the person swipes it away, or iOS ends it after its 8 hours, it isn't put back for that run; the next run gets a new one. Start times within 10 seconds of each other count as the same run, so an entry started offline keeps its activity when the server names it with its own start. iOS only lets the app start one while hiday is on screen, so a timer started from the widget gets its Live Activity the next time the app is opened.
- **The Lock Screen shows the Project, and Stop works without unlocking.** That's what the feature is for. Stopping a timer loses nothing and can be restarted, and the Project's name is no more sensitive than the notifications already shown (ADR-0039).

## Consequences

- **Stops made elsewhere arrive late.** A stop made on the web, on the desktop, or by a daily or weekly limit reaches the Lock Screen and the widget only when the app next runs, because the backend doesn't send push notifications. Updating a Live Activity by push (APNs) is the follow-up if that matters in practice.
- **Signing needs a real team.** Both targets carry the `group.io.hiday.app` App Group, so running on a device needs `DEVELOPMENT_TEAM` set, as before.
- **Android** follows the same shape (ADR-0045): an ordinary ongoing notification with Stop, not a foreground service, plus a widget, both going through its own queue.
