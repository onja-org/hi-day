---
status: accepted
---

# The phone writes every timer tap down before sending it

The iOS app (ADR-0040) needs to start and stop with no signal: on a train, in a basement, on a site with one bar. The desktop already does this (ADR-0025): `PendingTimerOps` holds a start or stop that couldn't be sent, replays it later with the time it was pressed, and the server accepts that time within limits, de-duplicates it by `opId`, and settles it. The phone uses the same server contract unchanged. Only the client is new.

## Decisions

- **Write first, then send.** The desktop tries the request and queues it only when it fails. The phone writes every tap to a file **before** sending it, then replays the queue in order. iOS can suspend or kill a backgrounded app at any moment. If a stop is tapped just before the phone is locked, the process may never live long enough to learn the request failed, and an "ask first, queue on failure" design would lose that stop. Sending each tap through the queue also keeps start-then-stop ordering intact without a second code path.
- **A tap sent promptly carries no timestamp.** A tap younger than 15 seconds when it is sent goes out bare, so the server's own clock decides, exactly as when online. Only an older tap sends `startedAt`/`endedAt`, and the server's 30-day backdating limit and clock checks from ADR-0025 apply to it.
- **The same verdicts as the desktop.** A queued action leaves the queue only when the server has decided: accepted, or refused with 400, 403, 404, 409, 410 or 422, which it would repeat on retry. A 5xx or 429 keeps it, with backoff (5s doubling, capped at five minutes). A request that never reached the server keeps it and retries on the next refresh or when the connection returns. A 401 signs the person out but **keeps the queue**: those are their hours, and logging in again sends them. A 2xx with an unreadable body counts as accepted, because the server did the work.
- **Offline-started entries get a local id until the server names them.** A start made offline gets an `offline-…` id. A stop of that entry refers to the local id. Once the start lands, its stops are rewritten to the server's id. If the server refuses the start, its stops are dropped, because sent with no id they would end whatever else this device was running. The queue file also remembers, for 30 days, which local ids landed and under what server id. The screen, or a snapshot saved a moment before the start was named, can still hold the local id after the start has left the queue. A stop recorded against it then resolves to the server's entry instead of being taken for a start that never landed and dropped. Phone timers are never swept (ADR-0039), so a dropped stop would leave the entry running for hours.
- **The queue belongs to a person.** Each action is stamped with the user and organisation. At sign-in, any other owner's actions are discarded, so one person's offline hours can never be sent under another's token.
- **The screen is remembered.** Projects, settings, today's totals and entries, the running entry and the last Project/Task are saved after every refresh. The app opens with no signal showing what it showed last, and the clock keeps ticking locally. The snapshot is used only for the same owner and is dropped at the end of the day it was taken. While actions are still waiting, the server's view of the timer is not applied, so a refresh can't undo a tap the server hasn't seen yet.
- **The person is told.** "Syncing N changes…" shows while actions wait and the server is reachable. With no connection, a notice says the time is saved on the phone. After five minutes out of touch with actions waiting (the desktop's `BACKLOG_WARNING_AFTER_MS`), the notice says so plainly. A refused action raises an alert naming what was lost. Logging out first tries to send everything and, if some can't go, asks before leaving it on the phone.

## Consequences

- Phone timers are exempt from the 30-minute sweep (ADR-0039), so the desktop's sweep-recovery logic isn't needed here: an offline phone's entry stays open until its own stop arrives.
- The queue and snapshot are plain JSON files in Application Support, not in the Keychain. They hold Project names and times, not credentials.
- Android should copy this design as written, including write-first.
