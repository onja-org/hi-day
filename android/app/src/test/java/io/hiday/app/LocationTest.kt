package io.hiday.app

import io.hiday.app.net.LocationFix
import io.hiday.app.offline.MemoryPendingOpStore
import io.hiday.app.offline.MemorySnapshotStore
import io.hiday.app.offline.OfflineSnapshot
import io.hiday.app.timer.TimerActions
import io.hiday.app.timer.TimerClock
import io.hiday.app.timer.TimerHub
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class LocationFixTest {
    @Test
    fun aGoodFixIsKept() {
        assertEquals(LocationFix(-18.9, 47.5, 8.0), LocationFix.usable(-18.9, 47.5, 8.0))
    }

    @Test
    fun anUnusableFixIsDropped() {
        assertNull("no accuracy", LocationFix.usable(-18.9, 47.5, -1.0))
        assertNull(LocationFix.usable(Double.NaN, 47.5, 8.0))
        assertNull(LocationFix.usable(95.0, 47.5, 8.0))
        assertNull(LocationFix.usable(-18.9, 200.0, 8.0))
        assertNull("says nothing", LocationFix.usable(-18.9, 47.5, 9000.0))
    }
}

/// Where a timer was started and stopped (ADR-0042), worked out without
/// the phone's location services.
class LocationStampTest {
    private val office = LocationFix(-18.9, 47.5, 10.0)

    /// A screen last saved by an organisation that records location.
    private fun snapshotTrackingLocation(lastProjectId: String? = null) = MemorySnapshotStore().apply {
        save(
            OfflineSnapshot(
                owner = session.owner, savedAt = Instant.now(), projectsEnabled = true, projects = listOf(project),
                allowedApps = "all", dayStart = Instant.now().plusSeconds(3600 * 24 * 365), clock = TimerClock(),
                todayEntries = emptyList(), lastProjectId = lastProjectId, locationTracking = true,
            ),
        )
    }

    @Test
    fun aTapCarriesWhereThePhoneWas() = runTest {
        val queue = MemoryPendingOpStore()
        val locator = FakeLocator().apply { fix = office }
        val model = makeModel(queue = queue, snapshots = snapshotTrackingLocation(), locator = locator)

        model.start(project, null)
        model.stop()

        assertEquals(listOf(office, office), queue.read().map { it.location })
        assertTrue("settled, so they can go", queue.read().all { it.awaitingLocationUntil == null })
        assertNotNull(model.locationNotice)
    }

    @Test
    fun aTapKeptOnDiskStillGetsItsLocation() = runTest {
        // The file keeps times to the millisecond; the phone's clock has
        // finer ones. The fix must still find its tap.
        val queue = JsonPendingOpStore()
        val locator = FakeLocator().apply { fix = office }
        val model = makeModel(queue = queue, snapshots = snapshotTrackingLocation(), locator = locator)

        model.start(project, null)

        assertEquals(office, queue.read().single().location)
        assertNull(queue.read().single().awaitingLocationUntil)
    }

    @Test
    fun aTapGoesWithoutALocationWhenNoneComes() = runTest {
        val queue = MemoryPendingOpStore()
        val locator = FakeLocator().apply { fix = null }
        val model = makeModel(queue = queue, snapshots = snapshotTrackingLocation(), locator = locator)

        model.start(project, null)

        assertEquals(1, locator.fixesAsked)
        assertNull(queue.read().single().location)
        assertNull("not held any longer", queue.read().single().awaitingLocationUntil)
    }

    @Test
    fun noLocationIsTakenWhenThePersonSaidNo() = runTest {
        val queue = MemoryPendingOpStore()
        val locator = FakeLocator().apply { isAuthorized = false; isDenied = true }
        val model = makeModel(queue = queue, snapshots = snapshotTrackingLocation(), locator = locator)

        model.start(project, null)

        assertEquals(0, locator.fixesAsked)
        assertNull(queue.read().single().location)
        assertNull(queue.read().single().awaitingLocationUntil)
        assertEquals(true, model.locationNotice?.contains("Settings"))
        assertEquals(false, model.wantsLocationPermission)
    }

    @Test
    fun noLocationIsTakenWhenTheOrganisationDoesntRecordIt() = runTest {
        val queue = MemoryPendingOpStore()
        val locator = FakeLocator().apply { fix = office }
        val model = makeModel(queue = queue, locator = locator)

        model.start(project, null)

        assertEquals(0, locator.fixesAsked)
        assertNull(queue.read().single().location)
        assertNull(model.locationNotice)
        assertEquals(false, model.wantsLocationPermission)
    }

    @Test
    fun aButtonTapWithHidayClosedGoesWithoutWaitingForAFix() = runTest {
        val queue = MemoryPendingOpStore()
        val locator = FakeLocator().apply { fix = office; onScreen = false }
        val hub = TimerHub(
            makeModel = { makeModel(queue = queue, snapshots = snapshotTrackingLocation("p1"), who = it, locator = locator) },
            loadSession = { session },
        )

        TimerActions.resume(hub)

        assertEquals("p1", hub.model?.running?.projectId)
        assertEquals(0, locator.fixesAsked)
        assertNull(queue.read().single().awaitingLocationUntil)
    }

    @Test
    fun theScreenAsksOnlyBeforeThePersonHasAnswered() = runTest {
        val locator = FakeLocator().apply { isAuthorized = false }
        val model = makeModel(snapshots = snapshotTrackingLocation(), locator = locator)
        assertTrue(model.wantsLocationPermission)
        locator.isAuthorized = true
        assertEquals(false, model.wantsLocationPermission)
    }
}
