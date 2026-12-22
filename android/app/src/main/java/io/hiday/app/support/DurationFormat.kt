package io.hiday.app.support

import kotlin.math.floor
import kotlin.math.max

object DurationFormat {
    /// `3:07:12`: the running clock.
    fun clock(seconds: Double): String {
        val total = max(0.0, floor(seconds)).toLong()
        return "%d:%02d:%02d".format(total / 3600, (total % 3600) / 60, total % 60)
    }

    /// `03:07:12`: the timer card's clock, padded like the desktop's.
    fun elapsed(seconds: Double): String {
        val total = max(0.0, floor(seconds)).toLong()
        return "%02d:%02d:%02d".format(total / 3600, (total % 3600) / 60, total % 60)
    }

    /// `2:05`: a project's total in its row, as the desktop's list shows it.
    fun hoursMinutes(seconds: Double): String {
        val minutes = max(0.0, floor(seconds)).toLong() / 60
        return "%d:%02d".format(minutes / 60, minutes % 60)
    }
}
