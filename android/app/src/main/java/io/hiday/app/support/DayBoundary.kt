package io.hiday.app.support

import java.time.Instant
import java.time.ZoneId

/// "Today" is the organisation's day, not the phone's.
object DayBoundary {
    fun startOfDay(instant: Instant, zone: ZoneId): Instant =
        instant.atZone(zone).toLocalDate().atStartOfDay(zone).toInstant()
}
