package io.hiday.app.support

import kotlin.math.floor
import kotlin.math.max

object DurationFormat {
    /// `3:07:12`: the running clock.
    fun clock(seconds: Double): String {
        val total = max(0.0, floor(seconds)).toLong()
        return "%d:%02d:%02d".format(total / 3600, (total % 3600) / 60, total % 60)
    }

    /// `2h 05m`: a project's or an entry's time today.
    fun short(seconds: Double): String {
        val minutes = max(0.0, floor(seconds)).toLong() / 60
        return "%dh %02dm".format(minutes / 60, minutes % 60)
    }
}
