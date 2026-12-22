package io.hiday.app

import io.hiday.app.net.HttpRequest
import io.hiday.app.net.HttpResponse
import io.hiday.app.net.Load
import io.hiday.app.net.Project
import io.hiday.app.net.ProjectTask
import io.hiday.app.offline.MemorySnapshotStore
import io.hiday.app.offline.OfflineSnapshot
import io.hiday.app.offline.PendingOp
import io.hiday.app.offline.PendingOpStore
import io.hiday.app.offline.SnapshotStore
import io.hiday.app.storage.StoredSession
import io.hiday.app.timer.TimerClock
import io.hiday.app.timer.TimerHub
import io.hiday.app.timer.TimerModel
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

internal val session = StoredSession(
    serverUrl = "https://hiday.test", deviceId = "d1", deviceToken = "token", userId = "u1",
    organisationId = "o1", email = "someone@acme.test", name = "Someone", organisationName = "Acme",
)
internal val project = Project(id = "p1", name = "Website", colour = "teal", taskCount = 0)

internal fun makeModel(
    queue: PendingOpStore = JsonPendingOpStore(),
    snapshots: SnapshotStore = MemorySnapshotStore(),
    load: Load = noSignal,
    reminders: FakeReminders = FakeReminders(),
    sync: FakeBackgroundSync = FakeBackgroundSync(),
    who: StoredSession = session,
    surfaces: FakeSurfaces = FakeSurfaces(),
    locator: FakeLocator = FakeLocator(),
) = TimerModel(who, queue, snapshots, load, reminders, sync, surfaces, locator)

/// A screen last saved with the Project list loaded.
internal fun snapshotWithProjects(lastProjectId: String? = null, allowedApps: String = "all") =
    MemorySnapshotStore().apply {
        save(
            OfflineSnapshot(
                owner = session.owner, savedAt = Instant.now(), projectsEnabled = true, projects = listOf(project),
                allowedApps = allowedApps, dayStart = Instant.now().plusSeconds(3600 * 24 * 365),
                clock = TimerClock(), todayEntries = emptyList(), lastProjectId = lastProjectId,
            ),
        )
    }

/// The screen's model with no server to reach: taps still take effect, are
/// kept, and are still there when the app is opened again.
class OfflineTimerModelTest {
    @Test
    fun aStartWithNoSignalRunsAtOnceAndWaitsToSync() = runTest {
        val sync = FakeBackgroundSync()
        val model = makeModel(sync = sync)

        model.start(project, null)

        assertEquals("p1", model.running?.projectId)
        assertEquals(true, model.running?.isLocal)
        assertEquals(1, model.pendingCount)
        assertFalse(model.isReachable)
        assertNotNull(model.connectionNotice())
        assertTrue(model.clock.isTicking)
        assertTrue("sent once there's a connection, even if the app is closed", sync.scheduled > 0)
    }

    @Test
    fun theRunningTimerAndWaitingTapsSurviveReopeningTheApp() = runTest {
        val queue = JsonPendingOpStore()
        val snapshots = MemorySnapshotStore()
        val model = makeModel(queue, snapshots)
        model.start(project, null)

        val reopened = makeModel(queue, snapshots)

        assertEquals(model.running, reopened.running)
        assertEquals(1, reopened.pendingCount)
        assertNull("the project list itself was never loaded", reopened.resumeProject)
    }

    @Test
    fun aStopWithNoSignalEndsTheTimerAndKeepsBothTaps() = runTest {
        val reminders = FakeReminders()
        val model = makeModel(snapshots = snapshotWithProjects(), reminders = reminders)
        model.start(project, null)

        model.stop()

        assertNull(model.running)
        assertEquals(2, model.pendingCount)
        assertFalse(model.clock.isTicking)
        assertEquals("Website", reminders.scheduled.single().second)
        assertTrue(reminders.cancelled > 0)
    }

    @Test
    fun anotherPersonsCachedScreenIsNotShown() = runTest {
        val snapshots = MemorySnapshotStore()
        makeModel(snapshots = snapshots).start(project, null)

        val someoneElse = session.copy(deviceToken = "other", userId = "u2", email = "other@acme.test")
        val theirs = makeModel(snapshots = snapshots, who = someoneElse)

        assertNull(theirs.running)
        assertFalse(theirs.isLoaded)
    }

    @Test
    fun playPicksUpTheLastProject() = runTest {
        val model = makeModel(snapshots = snapshotWithProjects(lastProjectId = "p1"))
        assertTrue(model.canResume)

        model.resume()

        assertEquals("p1", model.running?.projectId)
    }

    @Test
    fun theLastTasksNameIsKeptForTheCardAndPlay() = runTest {
        val snapshots = snapshotWithProjects()
        val model = makeModel(snapshots = snapshots)
        model.start(project, ProjectTask(id = "t1", name = "Homepage", status = "open"))
        model.stop()

        val reopened = makeModel(snapshots = snapshots)
        assertEquals("t1", reopened.lastTaskId)
        assertEquals("Homepage", reopened.lastTaskName)

        reopened.resume()

        assertEquals("t1", reopened.running?.taskId)
        assertEquals("Homepage", reopened.lastTaskName)
    }

    @Test
    fun playStartsNothingWhenOnlyTheDesktopMayTrack() = runTest {
        val queue = JsonPendingOpStore()
        val model = makeModel(queue, snapshotWithProjects(lastProjectId = "p1", allowedApps = "desktop_only"))
        assertFalse(model.canResume)

        model.resume()

        assertNull(model.running)
        assertTrue(queue.read().isEmpty())
    }
}

/// A tiny stand-in for the backend's `/device/*` routes.
private class FakeServer {
    val requests = mutableListOf<HttpRequest>()
    var running: String? = null
    var refuseStartWith: Pair<Int, String>? = null
    var signedOut = false
    private var created = 0

    val load: Load = { request ->
        requests += request
        val path = request.url.removePrefix("https://hiday.test").substringBefore("?")
        val now = "2026-12-03T10:00:00.000Z"
        when {
            signedOut -> HttpResponse(401, """{"message":"This device was signed out."}""")
            path.endsWith("/time-entries/start") -> refuseStartWith?.let { (status, message) ->
                HttpResponse(status, """{"message":"$message"}""")
            } ?: run {
                created += 1
                running = "e$created"
                HttpResponse(201, """{"id":"e$created","projectId":"p1","startedAt":"$now"}""")
            }
            path == "/device/time-entries/stop" -> {
                val id = running ?: "none"
                running = null
                HttpResponse(201, """{"id":"$id","projectId":"p1","startedAt":"$now","endedAt":"$now"}""")
            }
            path == "/device/time-entries/current" -> HttpResponse(
                200,
                if (running != null) """{"entry":{"id":"$running","projectId":"p1","startedAt":"$now"},"now":"$now","workedSeconds":5}"""
                else """{"entry":null,"elsewhere":null,"now":"$now","workedSeconds":0}""",
            )
            path == "/device/time-entries/totals" -> HttpResponse(200, """{"workedSeconds":600,"projects":[{"projectId":"p1","seconds":600}]}""")
            path == "/device/time-entries" -> HttpResponse(200, "[]")
            path == "/device/projects-setting" -> HttpResponse(200, """{"projectsEnabled":true}""")
            path == "/device/idle-policy" -> HttpResponse(200, """{"timezone":"Indian/Antananarivo"}""")
            path == "/device/capture-settings" -> HttpResponse(200, """{"allowedApps":"all"}""")
            path == "/device/projects" -> HttpResponse(200, """[{"id":"p1","name":"Website","colour":"teal","taskCount":0}]""")
            path == "/devices/heartbeat" -> HttpResponse(201, "")
            else -> HttpResponse(404, """{"message":"Not found: $path"}""")
        }
    }
}

/// The model against a server that answers.
class OnlineTimerModelTest {
    @Test
    fun aStartLandsAndTheScreenShowsTheServersEntry() = runTest {
        val server = FakeServer()
        val queue = JsonPendingOpStore()
        val model = makeModel(queue = queue, load = server.load)
        model.refresh(forceSettings = true)
        assertEquals(listOf("Website"), model.projects.map { it.name })

        model.start(model.projects.first(), null)

        assertEquals("e1", model.running?.id)
        assertEquals(0, model.pendingCount)
        assertTrue(queue.read().isEmpty())
        assertTrue(model.isReachable)
        assertEquals(605.0, model.clock.todaySeconds(model.clock.readAt), 0.001)

        model.stop()
        assertNull(model.running)
        assertEquals("Website", model.resumeProject?.name)
    }

    @Test
    fun aStartTheServerRefusesIsUndoneAndExplained() = runTest {
        val server = FakeServer().apply { refuseStartWith = 403 to "This project is archived." }
        val model = makeModel(load = server.load)

        model.start(project, null)

        assertNull(model.running)
        assertFalse(model.clock.isTicking)
        assertTrue(model.errorMessage!!.contains("This project is archived."))
    }

    @Test
    fun aSignedOutPhoneKeepsItsWaitingTaps() = runTest {
        val server = FakeServer().apply { signedOut = true }
        val queue = JsonPendingOpStore()
        val reminders = FakeReminders()
        val model = makeModel(queue = queue, load = server.load, reminders = reminders)
        var message: String? = null
        model.onSignedOut = { message = it }

        model.start(project, null)

        assertTrue(message!!.contains("kept"))
        assertEquals(listOf(PendingOp.Kind.START), queue.read().map { it.kind })
        assertTrue(reminders.cancelled > 0)
    }

    @Test
    fun aTapRecordedWhileOfflineIsSentWithItsTimeOnceBack() = runTest {
        var online = false
        val server = FakeServer()
        val queue = JsonPendingOpStore()
        val model = makeModel(queue = queue, load = { if (online) server.load(it) else noSignal(it) })
        model.start(project, null)
        assertEquals(1, model.pendingCount)

        online = true
        model.refresh()

        assertEquals(0, model.pendingCount)
        assertEquals("e1", model.running?.id)
        assertFalse(model.running!!.isLocal)
    }
}

/// The screen and the background sync share one model.
class TimerHubTest {
    private fun hub(signedIn: StoredSession?) = TimerHub(
        makeModel = { makeModel(who = it) },
        loadSession = { signedIn },
    )

    @Test
    fun theScreenAndTheBackgroundGetTheSameModel() {
        val hub = hub(session)
        val screens = hub.model(session)
        assertSame(screens, hub.signedInModel())
        assertSame(screens, hub.model(session))
    }

    @Test
    fun aNewSignInGetsANewModel() {
        val hub = hub(null)
        val first = hub.model(session)
        assertNotSame(first, hub.model(session.copy(deviceToken = "t2")))
    }

    @Test
    fun withTheAppClosedTheModelComesFromTheSavedSession() {
        assertNotNull(hub(session).signedInModel())
        assertNull("nobody signed in: nothing to send", hub(null).signedInModel())
    }
}
