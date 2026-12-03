package io.hiday.app.glance

import io.hiday.app.net.InstantSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Duration
import java.time.Instant
import kotlin.math.abs
import kotlin.math.max

/// What the ongoing notification and the home-screen widget show about the
/// timer: a small copy of the model's state, the same as the iPhone's.
///
/// Every time in it is on the *phone's* clock, because Android's
/// chronometers count from the phone's clock: the model moves the server's
/// times by the offset it measured. Everything that moves is a time a
/// chronometer counts from by itself, so nothing is redrawn every second.
@Serializable
data class TimerGlance(
    val state: State,
    /// The running Project's name, or "Tracking" when Projects are off.
    val label: String? = null,
    val colour: String? = null,
    /// When this phone's running entry started.
    @Serializable(with = InstantSerializer::class) val runningSince: Instant? = null,

    /// Today's worked time at `todayAsOf`, and whether it is still growing.
    val todaySeconds: Double,
    @Serializable(with = InstantSerializer::class) val todayAsOf: Instant,
    val todayTicking: Boolean,
    /// When the organisation's day ends; today's total starts again then.
    @Serializable(with = InstantSerializer::class) val dayEndsAt: Instant,

    /// What Start would pick back up, or null when a timer can't be started
    /// without opening the app (no Project tracked yet, or the organisation
    /// tracks time from the desktop only).
    val resumeLabel: String? = null,
    val canResume: Boolean,
) {
    @Serializable
    enum class State {
        /// This phone's timer is running.
        @SerialName("running") RUNNING,
        /// A timer is running on the web or another device.
        @SerialName("elsewhere") ELSEWHERE,
        @SerialName("idle") IDLE,
    }

    /// Today's worked time at `now`, starting from zero once the day ends.
    fun todaySeconds(now: Instant): Double {
        if (!now.isBefore(dayEndsAt)) {
            return if (todayTicking) seconds(dayEndsAt, now) else 0.0
        }
        if (!todayTicking) return todaySeconds
        return todaySeconds + max(0.0, seconds(todayAsOf, now))
    }

    /// The instant today's total would read zero, for a counting clock, or
    /// null while it isn't counting. After the day ends it counts from then.
    fun todayCountingFrom(now: Instant): Instant? {
        if (!todayTicking) return null
        if (!now.isBefore(dayEndsAt)) return dayEndsAt
        return todayAsOf.minusMillis((todaySeconds * 1000).toLong())
    }

    /// Whether the widget and the notification need redrawing. Each poll
    /// re-reads today's total a moment later and a little off, and measures
    /// the server's clock again, which on its own isn't worth a redraw.
    fun differsMeaningfully(other: TimerGlance): Boolean {
        val todayMoved = if (todayTicking && other.todayTicking) {
            val from = todayCountingFrom(todayAsOf) ?: todayAsOf
            val otherFrom = other.todayCountingFrom(other.todayAsOf) ?: other.todayAsOf
            abs(seconds(from, otherFrom)) >= TODAY_TOLERANCE_SECONDS
        } else {
            todayTicking != other.todayTicking || abs(todaySeconds - other.todaySeconds) >= TODAY_TOLERANCE_SECONDS
        }
        val sinceMoved = when {
            runningSince == null || other.runningSince == null -> runningSince != other.runningSince
            else -> abs(seconds(runningSince, other.runningSince)) >= SINCE_TOLERANCE_SECONDS
        }
        val rest = copy(todaySeconds = 0.0, todayAsOf = Instant.EPOCH, runningSince = null)
        val otherRest = other.copy(todaySeconds = 0.0, todayAsOf = Instant.EPOCH, runningSince = null)
        return todayMoved || sinceMoved || rest != otherRest
    }

    companion object {
        /// How far today's total may drift before it is redrawn.
        const val TODAY_TOLERANCE_SECONDS = 30.0

        /// How far the start may move, as the measured server offset
        /// jitters from poll to poll, before it is redrawn.
        const val SINCE_TOLERANCE_SECONDS = 2.0

        private fun seconds(from: Instant, to: Instant): Double = Duration.between(from, to).toMillis() / 1000.0
    }
}

/// Where the timer shows outside the app: the ongoing notification and the
/// home-screen widget. `LiveSurfaces` is the real one; tests use a fake.
interface TimerSurfaces {
    fun show(glance: TimerGlance)

    /// Signed out: nothing about this person stays on the phone's surfaces.
    fun clear()
}

object NoSurfaces : TimerSurfaces {
    override fun show(glance: TimerGlance) {}
    override fun clear() {}
}
