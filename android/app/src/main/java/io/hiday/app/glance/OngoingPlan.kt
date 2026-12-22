package io.hiday.app.glance

import java.time.Duration
import java.time.Instant

/// When to post, update or withdraw the ongoing "timer running"
/// notification: the iPhone's `LiveActivityPlan`. Pure, so the rules are
/// tested without a NotificationManager.
object OngoingPlan {
    enum class Step {
        NOTHING,

        /// Post it, or update the one showing (same id, so it replaces).
        SHOW,

        /// The timer stopped: withdraw it and forget the run.
        END,
    }

    /// How close two start times must be to be the same run. An entry
    /// started offline keeps its notification when the server names it
    /// with its own, slightly different, start.
    val SAME_RUN_TOLERANCE: Duration = Duration.ofSeconds(10)

    /// - `showing`: the notification is on the phone now.
    /// - `shownRunSince`: the start of the run it was last posted for.
    fun step(glance: TimerGlance?, showing: Boolean, shownRunSince: Instant?): Step {
        val since = glance?.runningSince
        if (glance == null || glance.state != TimerGlance.State.RUNNING || since == null) {
            return if (showing || shownRunSince != null) Step.END else Step.NOTHING
        }
        if (showing) return Step.SHOW
        val sameRun = shownRunSince != null && Duration.between(shownRunSince, since).abs() < SAME_RUN_TOLERANCE
        // Not showing for a run that already had it: the person swiped it
        // away (Android 14 allows that). It isn't put back for this run; the
        // next run gets a new one.
        return if (sameRun) Step.NOTHING else Step.SHOW
    }
}
