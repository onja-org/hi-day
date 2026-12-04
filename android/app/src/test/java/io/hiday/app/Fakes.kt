package io.hiday.app

import io.hiday.app.glance.TimerGlance
import io.hiday.app.glance.TimerSurfaces
import io.hiday.app.location.Locating
import io.hiday.app.net.ApiError
import io.hiday.app.net.LocationFix
import io.hiday.app.net.Load
import io.hiday.app.net.TimeEntry
import io.hiday.app.net.TimerTransport
import io.hiday.app.timer.BackgroundSync
import io.hiday.app.timer.TimerReminders
import kotlinx.coroutines.yield
import java.io.IOException
import java.time.Instant

/// Every request fails at once as "can't connect", as with no signal.
val noSignal: Load = { throw IOException("no signal") }

/// Records what the queue sends; answers from `replies`, then with success.
class FakeTransport : TimerTransport {
    sealed class Call {
        data class Start(val projectId: String?, val startedAt: Instant?) : Call()
        data class Stop(val entryId: String?, val endedAt: Instant?) : Call()
    }

    val calls = mutableListOf<Call>()
    val opIds = mutableListOf<String>()
    val locations = mutableListOf<LocationFix?>()

    /// null is success; anything else is thrown.
    val replies = ArrayDeque<ApiError?>()

    /// Runs while a start is "on the wire", for taps made mid-flush.
    var onStart: (() -> Unit)? = null
    private var created = 0

    override suspend fun start(
        projectId: String?, taskId: String?, startedAt: Instant?, opId: String, location: LocationFix?,
    ): TimeEntry {
        calls += Call.Start(projectId, startedAt)
        opIds += opId
        locations += location
        // On the wire: lets a second flush or a tap get in, as a real
        // request would.
        yield()
        onStart?.let {
            onStart = null
            it()
        }
        nextReply()
        created += 1
        return TimeEntry(id = "server-$created", projectId = projectId, taskId = taskId, startedAt = startedAt ?: Instant.now())
    }

    override suspend fun stop(entryId: String?, endedAt: Instant?, opId: String, location: LocationFix?): TimeEntry {
        calls += Call.Stop(entryId, endedAt)
        opIds += opId
        locations += location
        nextReply()
        return TimeEntry(id = entryId ?: "running", startedAt = Instant.now(), endedAt = endedAt ?: Instant.now())
    }

    private fun nextReply() {
        replies.removeFirstOrNull()?.let { throw it }
    }
}

class FakeReminders : TimerReminders {
    val scheduled = mutableListOf<Pair<Instant, String>>()
    var cancelled = 0
    override fun schedule(startedAt: Instant, label: String) {
        scheduled += startedAt to label
    }
    override fun cancelAll() {
        cancelled += 1
    }
}

class FakeBackgroundSync : BackgroundSync {
    var scheduled = 0
    override fun schedule() {
        scheduled += 1
    }
}

class FakeSurfaces : TimerSurfaces {
    val shown = mutableListOf<TimerGlance>()
    var cleared = 0
    override fun show(glance: TimerGlance) {
        shown += glance
    }
    override fun clear() {
        cleared += 1
    }
}

class FakeLocator : Locating {
    override var isAuthorized = true
    override var isDenied = false

    /// hiday is on screen.
    var onScreen = true
    override val canLocateNow: Boolean get() = isAuthorized && onScreen
    var fix: LocationFix? = null
    var fixesAsked = 0
    override suspend fun currentFix(timeout: java.time.Duration): LocationFix? {
        fixesAsked += 1
        return fix
    }
}

/// Round-trips through the same JSON as the file the app keeps, so a test
/// sees what a real phone does: times come back to the millisecond.
class JsonPendingOpStore : io.hiday.app.offline.PendingOpStore {
    private var text = io.hiday.app.net.HidayJson.encodeToString(
        io.hiday.app.offline.QueueFile.serializer(), io.hiday.app.offline.QueueFile(),
    )
    override fun load() = io.hiday.app.net.HidayJson.decodeFromString(io.hiday.app.offline.QueueFile.serializer(), text)
    override fun save(file: io.hiday.app.offline.QueueFile) {
        text = io.hiday.app.net.HidayJson.encodeToString(io.hiday.app.offline.QueueFile.serializer(), file)
    }
}
