package io.hiday.app

import io.hiday.app.glance.OngoingPlan
import io.hiday.app.glance.TimerGlance
import io.hiday.app.offline.MemoryPendingOpStore
import io.hiday.app.offline.PendingOp
import io.hiday.app.timer.ReminderSchedule
import io.hiday.app.timer.TimerActions
import io.hiday.app.timer.TimerHub
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Duration
import java.time.Instant

/// What the widget and the notification show, worked out without Android.
class TimerGlanceTest {
    private val now = Instant.ofEpochSecond(1_800_000_000)

    private fun glance(
        state: TimerGlance.State = TimerGlance.State.IDLE, label: String? = null, runningSince: Instant? = null,
        today: Double = 3600.0, asOf: Instant = now, ticking: Boolean = false, dayEndsIn: Long = 6 * 3600,
    ) = TimerGlance(
        state = state, label = label, runningSince = runningSince, todaySeconds = today, todayAsOf = asOf,
        todayTicking = ticking, dayEndsAt = now.plusSeconds(dayEndsIn), canResume = true,
    )

    @Test
    fun todayGrowsOnlyWhileTicking() {
        assertEquals(3660.0, glance(ticking = true).todaySeconds(now.plusSeconds(60)), 0.001)
        assertEquals(3600.0, glance(ticking = false).todaySeconds(now.plusSeconds(60)), 0.001)
    }

    @Test
    fun todayStartsAgainWhenTheDayEnds() {
        val idle = glance(ticking = false, dayEndsIn = 60)
        assertEquals("yesterday's total isn't today's", 0.0, idle.todaySeconds(now.plusSeconds(120)), 0.001)
        val running = glance(ticking = true, dayEndsIn = 60)
        assertEquals("counts from midnight", 60.0, running.todaySeconds(now.plusSeconds(120)), 0.001)
        assertEquals(now.plusSeconds(60), running.todayCountingFrom(now.plusSeconds(120)))
    }

    @Test
    fun aCountingTotalCountsFromWhenItWouldHaveReadZero() {
        assertEquals(now.minusSeconds(3600), glance(ticking = true).todayCountingFrom(now))
        assertNull(glance(ticking = false).todayCountingFrom(now))
    }

    @Test
    fun aPollAMomentLaterIsNotWorthARedraw() {
        // Read 15s later, the total 15.4s higher: the same counting clock.
        val earlier = glance(ticking = true)
        val later = glance(today = 3615.4, asOf = now.plusSeconds(15), ticking = true)
        assertFalse(later.differsMeaningfully(earlier))
    }

    @Test
    fun aServerOffsetThatJittersIsNotWorthARedraw() {
        val running = glance(state = TimerGlance.State.RUNNING, label = "Website", runningSince = now, ticking = true)
        assertFalse(running.copy(runningSince = now.plusMillis(300)).differsMeaningfully(running))
        assertTrue(running.copy(runningSince = now.plusSeconds(60)).differsMeaningfully(running))
    }

    @Test
    fun aTotalCorrectedByTheServerIsRedrawn() {
        val earlier = glance(ticking = true)
        val corrected = glance(today = 3600.0 + 15 + 600, asOf = now.plusSeconds(15), ticking = true)
        assertTrue(corrected.differsMeaningfully(earlier))
    }

    @Test
    fun aStartOrStopIsRedrawn() {
        val idle = glance()
        val running = glance(state = TimerGlance.State.RUNNING, label = "Website", runningSince = now, ticking = true)
        assertTrue(running.differsMeaningfully(idle))
        assertTrue(idle.differsMeaningfully(running))
    }
}

/// When the ongoing notification is posted, kept or withdrawn.
class OngoingPlanTest {
    private val since = Instant.ofEpochSecond(1_800_000_000)

    private fun running(since: Instant) = TimerGlance(
        state = TimerGlance.State.RUNNING, label = "Website", colour = "teal", runningSince = since,
        todaySeconds = 0.0, todayAsOf = since, todayTicking = true, dayEndsAt = since.plusSeconds(3600),
        canResume = true,
    )

    private val idle get() = running(since).copy(state = TimerGlance.State.IDLE, runningSince = null)

    @Test
    fun aNewRunPostsOne() {
        assertEquals(OngoingPlan.Step.SHOW, OngoingPlan.step(running(since), showing = false, shownRunSince = null))
    }

    @Test
    fun theOneShowingIsUpdated() {
        assertEquals(OngoingPlan.Step.SHOW, OngoingPlan.step(running(since), showing = true, shownRunSince = since))
    }

    @Test
    fun oneThePersonSwipedAwayIsNotPutBack() {
        assertEquals(OngoingPlan.Step.NOTHING, OngoingPlan.step(running(since), showing = false, shownRunSince = since))
        // An offline start the server named with its own, slightly different, start.
        assertEquals(
            OngoingPlan.Step.NOTHING,
            OngoingPlan.step(running(since.plusMillis(1700)), showing = false, shownRunSince = since),
        )
    }

    @Test
    fun aDifferentRunGetsANewOne() {
        val later = since.plusSeconds(3600)
        assertEquals(OngoingPlan.Step.SHOW, OngoingPlan.step(running(later), showing = false, shownRunSince = since))
    }

    @Test
    fun stoppingWithdrawsItAndForgetsTheRun() {
        assertEquals(OngoingPlan.Step.END, OngoingPlan.step(idle, showing = true, shownRunSince = since))
        assertEquals(
            "so a quick restart gets a new one",
            OngoingPlan.Step.END, OngoingPlan.step(idle, showing = false, shownRunSince = since),
        )
        assertEquals(OngoingPlan.Step.NOTHING, OngoingPlan.step(idle, showing = false, shownRunSince = null))
        assertEquals(OngoingPlan.Step.END, OngoingPlan.step(null, showing = true, shownRunSince = since))
    }
}

class ReminderScheduleTest {
    private val start = Instant.ofEpochSecond(1_800_000_000)
    private fun at(hours: Double) = start.plusMillis((hours * 3600_000).toLong())

    @Test
    fun everyTwoHoursUpToTwelve() {
        assertEquals(listOf(2, 4, 6, 8, 10, 12), ReminderSchedule.reminders(start).map { it.hours })
        assertEquals(start.plus(Duration.ofHours(12)), ReminderSchedule.reminders(start).last().at)
    }

    @Test
    fun theAlarmStepsTowardsTheReminderSoItIsNeverHoursLate() {
        // An inexact alarm can go off up to 3/4 of its delay late.
        var now = start
        var wakes = 0
        while (true) {
            val step = ReminderSchedule.step(start, 0, now)
            assertNull("nothing due yet", step.show)
            val wake = step.wakeAt!!
            val latest = wake.plusMillis(Duration.between(now, wake).toMillis() * 3 / 4)
            if (wake == at(2.0)) {
                assertTrue("at most 7.5 minutes late", Duration.between(wake, latest) <= Duration.ofSeconds(450))
                break
            }
            assertFalse("even its latest is before the reminder", latest.isAfter(at(2.0)))
            now = latest
            wakes += 1
        }
        assertTrue("a handful of wakes, not hundreds", wakes in 1..10)
    }

    @Test
    fun aDueReminderIsShownOnceAndTheNextIsAimedFor() {
        val step = ReminderSchedule.step(start, 0, at(2.05))
        assertEquals(2, step.show?.hours)
        assertTrue(step.wakeAt!!.isBefore(at(4.0)))
        assertNull("already shown", ReminderSchedule.step(start, 2, at(2.1)).show)
    }

    @Test
    fun aPhoneOffPastSeveralShowsOnlyTheLatest() {
        assertEquals(6, ReminderSchedule.step(start, 2, at(7.0)).show?.hours)
    }

    @Test
    fun afterTwelveHoursThereIsNothingLeftToWakeFor() {
        val step = ReminderSchedule.step(start, 10, at(12.5))
        assertEquals(12, step.show?.hours)
        assertNull(step.wakeAt)
    }

    @Test
    fun aRunFirstSeenHoursInDoesNotRemindAtOnce() {
        assertEquals(4, ReminderSchedule.alreadyPast(start, at(5.0)))
        assertEquals(0, ReminderSchedule.alreadyPast(start, start))
        assertNull(ReminderSchedule.step(start, 4, at(5.0)).show)
    }

    @Test
    fun aShorterHourForTryingThemOut() {
        assertEquals(start.plusSeconds(120), ReminderSchedule.reminders(start, Duration.ofMinutes(1)).first().at)
    }
}

/// The notification and widget buttons share the screen's model and queue.
class TimerActionsTest {
    private fun hub(
        snapshots: io.hiday.app.offline.SnapshotStore = io.hiday.app.offline.MemorySnapshotStore(),
        queue: MemoryPendingOpStore = MemoryPendingOpStore(),
        surfaces: FakeSurfaces = FakeSurfaces(),
    ) = TimerHub(
        makeModel = { makeModel(queue = queue, snapshots = snapshots, who = it, surfaces = surfaces) },
        loadSession = { session },
    )

    @Test
    fun stopFromTheNotificationGoesThroughTheQueue() = runTest {
        val queue = MemoryPendingOpStore()
        val hub = hub(queue = queue)
        val model = hub.model(session)
        model.start(project, null)

        TimerActions.stop(hub)

        assertNull(model.running)
        assertEquals(listOf(PendingOp.Kind.START, PendingOp.Kind.STOP), queue.read().map { it.kind })
    }

    @Test
    fun startFromTheWidgetPicksUpTheLastProject() = runTest {
        val queue = MemoryPendingOpStore()
        val hub = hub(snapshots = snapshotWithProjects(lastProjectId = "p1"), queue = queue)

        TimerActions.resume(hub)

        assertEquals("p1", hub.model?.running?.projectId)
        assertEquals(listOf(PendingOp.Kind.START), queue.read().map { it.kind })
    }

    @Test
    fun theWidgetCantStartWhatOnlyTheAppCanChoose() = runTest {
        for ((lastProjectId, allowedApps) in listOf(null to "all", "p1" to "desktop_only")) {
            val queue = MemoryPendingOpStore()
            val hub = hub(snapshots = snapshotWithProjects(lastProjectId, allowedApps), queue = queue)

            TimerActions.resume(hub)

            assertNull(hub.model?.running)
            assertTrue(queue.read().isEmpty())
            assertEquals(false, hub.model?.glance?.canResume)
        }
    }

    @Test
    fun theSurfacesAreRedrawnForATapButNotForNothing() = runTest {
        val surfaces = FakeSurfaces()
        val model = hub(snapshots = snapshotWithProjects(lastProjectId = "p1"), surfaces = surfaces).model(session)
        val before = surfaces.shown.size

        model.start(project, null)
        assertEquals(TimerGlance.State.RUNNING, surfaces.shown.last().state)
        assertEquals("Website", surfaces.shown.last().label)
        assertNotNull(surfaces.shown.last().runningSince)
        val afterStart = surfaces.shown.size
        assertTrue(afterStart > before)

        model.showGlance()
        assertEquals("nothing changed", afterStart, surfaces.shown.size)
        model.showGlance(force = true)
        assertEquals(afterStart + 1, surfaces.shown.size)

        model.stop()
        assertEquals(TimerGlance.State.IDLE, surfaces.shown.last().state)
        assertEquals("Website", surfaces.shown.last().resumeLabel)
    }

    @Test
    fun signingOutClearsTheSurfaces() = runTest {
        val server = FakeServerForSignOut()
        val surfaces = FakeSurfaces()
        val model = makeModel(load = server.load, surfaces = surfaces)
        model.onSignedOut = {}

        model.start(project, null)

        assertTrue(surfaces.cleared > 0)
    }
}

/// Answers every request with 401, as for a phone signed out from the web.
private class FakeServerForSignOut {
    val load: io.hiday.app.net.Load = {
        io.hiday.app.net.HttpResponse(401, """{"message":"This device was signed out."}""")
    }
}
