package io.hiday.app

import io.hiday.app.timer.TimerClock
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import java.time.Instant

class TimerClockTest {
    private val readAt = Instant.ofEpochSecond(1_000_000)

    private fun Instant.plusSeconds(seconds: Int): Instant = plusSeconds(seconds.toLong())

    @Test
    fun runningTimeGrowsFromWhenTheServerAnswered() {
        val clock = TimerClock(completedSeconds = 3600.0, openSeconds = 600.0, readAt = readAt, isTicking = true)
        assertEquals(4230.0, clock.todaySeconds(readAt.plusSeconds(30)), 0.001)
    }

    @Test
    fun pausedTimeIsFrozen() {
        val clock = TimerClock(openSeconds = 600.0, readAt = readAt, isTicking = false)
        assertEquals(600.0, clock.todaySeconds(readAt.plusSeconds(3600)), 0.001)
    }

    @Test
    fun onlyTheRunningProjectGainsLiveTime() {
        val clock = TimerClock(
            completedByProject = mapOf("a" to 100.0, "b" to 200.0), openSeconds = 50.0, readAt = readAt,
            isTicking = true, hasRunningEntry = true, runningProjectId = "a",
        )
        val now = readAt.plusSeconds(10)
        assertEquals(160.0, clock.seconds("a", now), 0.001)
        assertEquals(200.0, clock.seconds("b", now), 0.001)
    }

    @Test
    fun aTimerOnAnotherDeviceAddsToTodayButToNoProjectHere() {
        val clock = TimerClock(
            completedByProject = mapOf("a" to 100.0), openSeconds = 50.0, readAt = readAt,
            isTicking = true, hasRunningEntry = false,
        )
        assertEquals(50.0, clock.todaySeconds(readAt), 0.001)
        assertEquals(100.0, clock.seconds("a", readAt), 0.001)
    }

    @Test
    fun aPhoneClockBehindTheAnswerNeverCountsBackwards() {
        val clock = TimerClock(openSeconds = 600.0, readAt = readAt, isTicking = true)
        assertEquals(600.0, clock.todaySeconds(readAt.plusSeconds(-5)), 0.001)
    }

    @Test
    fun aStopMovesTheRunningTimeIntoItsProjectsTotal() {
        val clock = TimerClock(completedByProject = mapOf("a" to 100.0))
            .projectStart("a", readAt)
            .projectStop(readAt.plusSeconds(60))

        assertEquals(160.0, clock.completedByProject["a"]!!, 0.001)
        assertEquals(60.0, clock.todaySeconds(readAt.plusSeconds(600)), 0.001)
        assertFalse(clock.hasRunningEntry)
    }

    @Test
    fun timeOnNoProjectIsKeptApartFromEveryProject() {
        val clock = TimerClock().projectStart(null, readAt).projectStop(readAt.plusSeconds(60))
        assertEquals(60.0, clock.seconds(null, readAt), 0.001)
        assertEquals(0.0, clock.seconds("a", readAt), 0.001)
    }

    @Test
    fun aNewDayStartsFromNothingAndCountsARunningTimerFromMidnight() {
        val midnight = readAt
        val clock = TimerClock(completedSeconds = 30_000.0)
            .startNewDay(midnight, runningSince = midnight.plusSeconds(-3600))

        assertEquals(120.0, clock.todaySeconds(midnight.plusSeconds(120)), 0.001)
    }
}
