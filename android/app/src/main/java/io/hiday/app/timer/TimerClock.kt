package io.hiday.app.timer

import io.hiday.app.net.InstantSerializer
import kotlinx.serialization.Serializable
import java.time.Duration
import java.time.Instant
import kotlin.math.max

/// Today's worked time, as the server last reported it plus what has run
/// since. Pure, so it can be tested without a network or a clock.
@Serializable
data class TimerClock(
    /// Worked seconds today beyond the open entries (`/totals`).
    val completedSeconds: Double = 0.0,
    /// Each Project's completed seconds today, keyed by `projectKey`.
    val completedByProject: Map<String, Double> = emptyMap(),
    /// Worked seconds of the open entries at `readAt` (`/current`).
    val openSeconds: Double = 0.0,
    /// When `openSeconds` was received, on the phone's own clock.
    @Serializable(with = InstantSerializer::class) val readAt: Instant = Instant.EPOCH,
    /// Whether the open time is still growing (running and not paused).
    val isTicking: Boolean = false,
    /// The Project the phone's own running entry is on, if any.
    val runningProjectId: String? = null,
    val hasRunningEntry: Boolean = false,
) {
    companion object {
        /// The map key for time on no Project.
        private const val NO_PROJECT = ""

        fun projectKey(projectId: String?) = projectId ?: NO_PROJECT
    }

    /// Open time right now: frozen while paused, growing while running.
    fun openSeconds(now: Instant): Double {
        if (!isTicking) return openSeconds
        return openSeconds + max(0.0, Duration.between(readAt, now).toMillis() / 1000.0)
    }

    fun todaySeconds(now: Instant): Double = completedSeconds + openSeconds(now)

    fun seconds(forProject: String?, now: Instant): Double {
        val completed = completedByProject[projectKey(forProject)] ?: 0.0
        if (!hasRunningEntry || runningProjectId != forProject) return completed
        return completed + openSeconds(now)
    }

    // Offline projections
    //
    // What a tap does to the clock before the server has heard of it. The
    // next answer from the server replaces all of this with the real figures.

    /// A timer started at `now`. Anything already running was stopped first.
    fun projectStart(projectId: String?, now: Instant) = copy(
        openSeconds = 0.0,
        readAt = now,
        isTicking = true,
        hasRunningEntry = true,
        runningProjectId = projectId,
    )

    /// The running timer stopped at `now`: its time moves into today's
    /// completed figures, for the day and for its Project.
    fun projectStop(now: Instant): TimerClock {
        val open = openSeconds(now)
        var byProject = completedByProject
        if (hasRunningEntry) {
            val key = projectKey(runningProjectId)
            byProject = byProject + (key to (byProject[key] ?: 0.0) + open)
        }
        return copy(
            completedSeconds = completedSeconds + open,
            completedByProject = byProject,
            openSeconds = 0.0,
            readAt = now,
            isTicking = false,
            hasRunningEntry = false,
            runningProjectId = null,
        )
    }

    /// A new day began while offline: nothing is completed yet, and a timer
    /// still running counts only from midnight (or its own start, if later).
    fun startNewDay(dayStart: Instant, runningSince: Instant?) = copy(
        completedSeconds = 0.0,
        completedByProject = emptyMap(),
        openSeconds = 0.0,
        readAt = if (runningSince != null && runningSince.isAfter(dayStart)) runningSince else dayStart,
        isTicking = runningSince != null,
    )
}
