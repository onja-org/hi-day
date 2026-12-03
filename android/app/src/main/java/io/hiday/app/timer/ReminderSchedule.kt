package io.hiday.app.timer

import java.time.Duration
import java.time.Instant

/// When the "still running" reminders go off: every two hours of running,
/// up to twelve.
///
/// Android gives an inexact alarm a window of three quarters of its delay,
/// so one set two hours ahead may go off at three and a half, and one set
/// twelve hours ahead at twenty-one. Exact alarms need a permission hiday
/// shouldn't ask for. So only one alarm is set at a time, and it steps
/// towards the next reminder: each wake is set early enough that even its
/// latest possible time is before the reminder, until the reminder is
/// close, when it is set for the reminder itself.
object ReminderSchedule {
    val HOURS = listOf(2, 4, 6, 8, 10, 12)

    /// Within this of a reminder, the alarm is set for the reminder itself,
    /// so it is at most three quarters of this late: ten minutes for a real
    /// hour, and scaled with a debug build's short one so the stepping shows.
    fun closeEnough(hour: Duration): Duration = hour.dividedBy(6)

    data class Reminder(val hours: Int, val at: Instant)

    data class Step(
        /// A reminder to show now, or null.
        val show: Reminder?,
        /// When to wake next, or null when there are no reminders left.
        val wakeAt: Instant?,
    )

    /// `hour` is an hour, except in a debug build made to try reminders out
    /// (`-Phiday.reminderHourSeconds`).
    fun reminders(startedAt: Instant, hour: Duration = Duration.ofHours(1)): List<Reminder> =
        HOURS.map { Reminder(it, startedAt.plus(hour.multipliedBy(it.toLong()))) }

    /// For a run first seen at `now`: the reminders already past count as
    /// shown, so opening hiday five hours into a run doesn't remind at once.
    fun alreadyPast(startedAt: Instant, now: Instant, hour: Duration = Duration.ofHours(1)): Int =
        reminders(startedAt, hour).lastOrNull { !it.at.isAfter(now) }?.hours ?: 0

    /// What to do on waking at `now`, with reminders up to `shownHours`
    /// already shown. A phone that was off past several shows only the
    /// latest.
    fun step(startedAt: Instant, shownHours: Int, now: Instant, hour: Duration = Duration.ofHours(1)): Step {
        val all = reminders(startedAt, hour)
        val show = all.lastOrNull { it.hours > shownHours && !it.at.isAfter(now) }
        val next = all.firstOrNull { it.at.isAfter(now) } ?: return Step(show, null)
        val remaining = Duration.between(now, next.at)
        val wakeAt = if (remaining <= closeEnough(hour)) {
            next.at
        } else {
            // Woken at the latest at `now + remaining * 4/7 * 7/4`: the reminder.
            now.plus(remaining.multipliedBy(4).dividedBy(7))
        }
        return Step(show, wakeAt)
    }
}
