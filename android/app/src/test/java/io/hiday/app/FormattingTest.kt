package io.hiday.app

import io.hiday.app.net.Iso8601
import io.hiday.app.support.DayBoundary
import io.hiday.app.support.DurationFormat
import io.hiday.app.support.ServerAddress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

class FormattingTest {
    @Test
    fun clock() {
        assertEquals("0:00:00", DurationFormat.clock(0.0))
        assertEquals("3:07:12", DurationFormat.clock(11_232.9))
        assertEquals("0:00:00", DurationFormat.clock(-4.0))
    }

    @Test
    fun elapsed() {
        assertEquals("00:00:00", DurationFormat.elapsed(0.0))
        assertEquals("03:07:12", DurationFormat.elapsed(11_232.9))
        assertEquals("00:00:00", DurationFormat.elapsed(-4.0))
    }

    @Test
    fun hoursMinutes() {
        assertEquals("2:05", DurationFormat.hoursMinutes(7_500.0))
        assertEquals("0:00", DurationFormat.hoursMinutes(59.0))
        assertEquals("12:30", DurationFormat.hoursMinutes(45_000.0))
    }

    @Test
    fun todayStartsAtTheOrganisationsMidnight() {
        // 02:00 UTC is still the previous evening in Los Angeles.
        val instant = Instant.parse("2026-12-02T02:00:00.000Z")
        assertEquals(
            Instant.parse("2026-12-01T08:00:00.000Z"),
            DayBoundary.startOfDay(instant, ZoneId.of("America/Los_Angeles")),
        )
    }

    @Test
    fun datesGoOutWithMilliseconds() {
        assertEquals("2026-12-02T08:00:00.123Z", Iso8601.format(Instant.parse("2026-12-02T08:00:00.123456Z")))
    }

    @Test
    fun serverAddresses() {
        assertEquals("https://api.hiday.io", ServerAddress.parse(" https://api.hiday.io/ "))
        assertNotNull(ServerAddress.parse("http://localhost:3001"))
        assertNotNull(ServerAddress.parse("http://192.168.1.20:3001"))
        assertNull(ServerAddress.parse("http://api.example.com"))
        assertNull(ServerAddress.parse("not a url"))
    }
}
