package io.hiday.app.timer

import java.time.Instant

/// "Still working?" notifications while a timer runs (see `AlarmReminders`).
interface TimerReminders {
    /// Replaces any reminders with ones for an entry running since `startedAt`.
    fun schedule(startedAt: Instant, label: String)
    fun cancelAll()
}

/// Sends what's waiting once there's a connection, even if the app is no
/// longer open (see `QueueSync`).
interface BackgroundSync {
    fun schedule()
}

object NoReminders : TimerReminders {
    override fun schedule(startedAt: Instant, label: String) {}
    override fun cancelAll() {}
}

object NoBackgroundSync : BackgroundSync {
    override fun schedule() {}
}
