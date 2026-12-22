package io.hiday.app.offline

import androidx.core.util.AtomicFile
import io.hiday.app.net.HidayJson
import io.hiday.app.net.InstantSerializer
import io.hiday.app.net.LocationFix
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.io.File
import java.time.Instant

/// One timer action waiting to reach the server, in the order it happened.
/// A switch is recorded as a stop and a start at the same instant.
@Serializable
data class PendingOp(
    val kind: Kind,
    /// When it happened, on the server's clock as best the phone knows it.
    @Serializable(with = InstantSerializer::class) val at: Instant,
    /// Generated once, before the first attempt, and reused on every replay
    /// so the server recognises a repeat instead of acting twice.
    val opId: String,
    /// Who took it: see `StoredSession.owner`. Only the owner's actions are
    /// ever sent, so they can't land on somebody else's timesheet.
    val owner: String,
    val projectId: String? = null,
    val taskId: String? = null,
    /// Stop: the server's id for the entry it ends, once known. Neither this
    /// nor `localEntryId` means "whatever this device has running".
    val entryId: String? = null,
    /// Start: the local id of the entry it stands for. Stop: the local entry
    /// it ends, until that entry's start lands and the server names it.
    val localEntryId: String? = null,
    /// Where the phone was when it was tapped (ADR-0042).
    val location: LocationFix? = null,
    /// Held back until a fix arrives or this passes, whichever is first, so
    /// a poll can't send the tap a moment before its location is known.
    @Serializable(with = InstantSerializer::class) val awaitingLocationUntil: Instant? = null,
) {
    @Serializable
    enum class Kind {
        @SerialName("start") START,
        @SerialName("stop") STOP,
    }
}

/// A start that reached the server, remembered after it leaves the queue.
/// The screen (or a snapshot saved a moment too early) can still hold the
/// entry's local id; a stop recorded against it then still finds the entry
/// instead of being taken for one whose start never landed.
@Serializable
data class LandedStart(
    val localEntryId: String,
    /// The server's id for it, or null when it landed but the reply couldn't
    /// be read: its stops then end whatever this device runs.
    val entryId: String? = null,
    val owner: String,
    @Serializable(with = InstantSerializer::class) val landedAt: Instant,
)

/// Everything the queue keeps on disk, written in one piece.
@Serializable
data class QueueFile(val ops: List<PendingOp> = emptyList(), val landed: List<LandedStart> = emptyList())

/// Where the queue lives between launches.
interface PendingOpStore {
    fun load(): QueueFile
    fun save(file: QueueFile)

    fun read(): List<PendingOp> = load().ops
    fun write(ops: List<PendingOp>) = save(load().copy(ops = ops))
}

class MemoryPendingOpStore : PendingOpStore {
    private var file = QueueFile()
    override fun load() = file
    override fun save(file: QueueFile) {
        this.file = file
    }
}

/// A JSON file in the app's private storage, written atomically: the queue
/// is somebody's hours, and a half-written file would lose all of them.
class FilePendingOpStore(file: File) : PendingOpStore {
    private val atomic = AtomicFile(file)

    @Synchronized
    override fun load(): QueueFile {
        val text = runCatching { atomic.readFully().decodeToString() }.getOrNull() ?: return QueueFile()
        return runCatching { HidayJson.decodeFromString(QueueFile.serializer(), text) }.getOrNull() ?: QueueFile()
    }

    @Synchronized
    override fun save(file: QueueFile) {
        if (file.ops.isEmpty() && file.landed.isEmpty()) {
            atomic.delete()
            return
        }
        writeAtomically(atomic, HidayJson.encodeToString(QueueFile.serializer(), file))
    }
}

internal fun writeAtomically(atomic: AtomicFile, text: String) {
    val stream = atomic.startWrite()
    try {
        stream.write(text.toByteArray())
        atomic.finishWrite(stream)
    } catch (error: Exception) {
        atomic.failWrite(stream)
    }
}
