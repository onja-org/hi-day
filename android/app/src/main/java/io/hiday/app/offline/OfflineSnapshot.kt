package io.hiday.app.offline

import androidx.core.util.AtomicFile
import io.hiday.app.net.HidayJson
import io.hiday.app.net.InstantSerializer
import io.hiday.app.net.Project
import io.hiday.app.net.TimesheetEntry
import io.hiday.app.timer.TimerClock
import kotlinx.serialization.Serializable
import java.io.File
import java.time.Instant

/// The last thing the server said about everything the screen shows, kept on
/// disk so the app opens with no signal (ADR-0025's offline cache, for the
/// phone). It holds only what was *received*; the queue holds what is
/// waiting to be sent. Keyed to the owner, so one person's Projects are
/// never shown to the next person on the phone.
@Serializable
data class OfflineSnapshot(
    val owner: String,
    @Serializable(with = InstantSerializer::class) val savedAt: Instant,
    val projectsEnabled: Boolean,
    val projects: List<Project>,
    val allowedApps: String,
    val timezone: String? = null,
    val webAppUrl: String? = null,
    val disclosureText: String? = null,
    /// Today's figures, and which day they belong to.
    @Serializable(with = InstantSerializer::class) val dayStart: Instant,
    val clock: TimerClock,
    val todayEntries: List<TimesheetEntry>,
    /// This phone's running entry, as the screen last showed it.
    val running: LocalEntry? = null,
    val elsewhereRunning: Boolean = false,
    @Serializable(with = InstantSerializer::class) val lastHeardFromServer: Instant? = null,
    /// What Play picks back up: see `TimerModel.resume`.
    val lastProjectId: String? = null,
    val lastTaskId: String? = null,
    /// That Task's name, for the timer card. Null in older snapshots.
    val lastTaskName: String? = null,
    /// Whether the organisation records where taps happen (ADR-0042), so a
    /// tap made offline still waits for its location. Null in a snapshot
    /// saved before this existed, which reads as off.
    val locationTracking: Boolean? = null,
)

interface SnapshotStore {
    fun load(): OfflineSnapshot?
    fun save(snapshot: OfflineSnapshot)
    fun clear()
}

class MemorySnapshotStore : SnapshotStore {
    private var snapshot: OfflineSnapshot? = null
    override fun load() = snapshot
    override fun save(snapshot: OfflineSnapshot) {
        this.snapshot = snapshot
    }
    override fun clear() {
        snapshot = null
    }
}

class FileSnapshotStore(file: File) : SnapshotStore {
    private val atomic = AtomicFile(file)

    @Synchronized
    override fun load(): OfflineSnapshot? {
        val text = runCatching { atomic.readFully().decodeToString() }.getOrNull() ?: return null
        return runCatching { HidayJson.decodeFromString(OfflineSnapshot.serializer(), text) }.getOrNull()
    }

    @Synchronized
    override fun save(snapshot: OfflineSnapshot) {
        writeAtomically(atomic, HidayJson.encodeToString(OfflineSnapshot.serializer(), snapshot))
    }

    @Synchronized
    override fun clear() {
        atomic.delete()
    }
}
