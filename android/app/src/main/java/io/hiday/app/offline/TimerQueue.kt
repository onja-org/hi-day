package io.hiday.app.offline

import io.hiday.app.net.LocationFix
import io.hiday.app.net.TimeEntry
import io.hiday.app.net.TimerTransport
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.time.Duration
import java.time.Instant
import java.util.UUID
import kotlin.math.min
import kotlin.math.pow

/// An action the server refused for good: the Project was archived while
/// the phone was away, a work-time limit was reached, a start reached back
/// too far. The time is lost either way; this is so the person is told.
data class RefusedOp(val op: PendingOp, val message: String)

data class FlushResult(
    /// Nothing of this owner's is left waiting.
    var settled: Boolean = false,
    val refused: MutableList<RefusedOp> = mutableListOf(),
    /// The session was refused mid-replay. The queue is kept: these are the
    /// person's hours, and logging in again brings them back.
    var signedOut: Boolean = false,
    /// Entries started offline that the server has now named, by local id.
    val named: MutableMap<String, TimeEntry> = mutableMapOf(),
    /// The server answered at least once.
    var reachedServer: Boolean = false,
    /// The last send never reached the server.
    var unreachable: Boolean = false,
)

/// Start and stop that work with no signal: the phone's port of the
/// desktop's `PendingTimerOps` (ADR-0025), the same design as the iPhone's
/// (ADR-0041).
///
/// Every tap is written here **before** anything is sent, then the queue is
/// replayed in order. Android can kill a backgrounded app without warning,
/// so asking first and queueing only on failure could lose a stop tapped
/// just before the phone was locked. A replay carries the time the button
/// was pressed, so hours land when they were worked, not when the signal
/// came back. A tap sent within a few seconds goes without a timestamp, and
/// the server's own clock decides, exactly as when online.
///
/// An action leaves the queue only on a verdict (`ServerVerdict`): accepted,
/// or refused in terms the server would repeat. A deploy, a 503 or a dead
/// connection keeps it in place.
///
/// Used from one thread (the main one); `flush` suspends for the network.
class TimerQueue(
    private val store: PendingOpStore,
    private val owner: String,
    private val now: () -> Instant = Instant::now,
) {
    private var attempts = 0
    private var nextAttemptAt: Instant = Instant.MIN
    private val flushing = Mutex()

    companion object {
        /// A tap younger than this is sent as "now"; older ones carry their time.
        val FRESH_WINDOW: Duration = Duration.ofSeconds(15)

        /// How long a landed start's name is kept: the server accepts nothing
        /// reaching back further (`MAX_DEVICE_BACKDATE_MS`).
        val LANDED_MEMORY: Duration = Duration.ofDays(30)

        /// 5s, 10s, 20s … capped at five minutes.
        fun retryDelay(attempts: Int): Duration {
            val seconds = min(300.0, 5 * 2.0.pow(maxOf(0, attempts - 1).toDouble()))
            return Duration.ofMillis((seconds * 1000).toLong())
        }

        private fun newId() = UUID.randomUUID().toString().lowercase()
    }

    // Reading

    /// This owner's actions, oldest first. Read from the store every time,
    /// never held across a suspension, so an action recorded mid-flush is
    /// never written over.
    val pending: List<PendingOp> get() = store.read().filter { it.owner == owner }

    val hasPending: Boolean get() = pending.isNotEmpty()

    /// Whether a replay may be attempted now: false only while backing off
    /// a server that answered "not now".
    val isDue: Boolean get() = !now().isBefore(nextAttemptAt)

    /// Drops everybody else's actions: at sign-in, so a previous person's
    /// queued hours can never be sent under this person's token.
    fun discardOtherOwners() {
        val before = store.load()
        val after = before.copy(
            ops = before.ops.filter { it.owner == owner },
            landed = before.landed.filter { it.owner == owner },
        )
        if (after != before) store.save(after)
    }

    /// The entry under the server's id, if it was started offline and that
    /// start has since landed; otherwise unchanged.
    fun resolve(entry: LocalEntry): LocalEntry {
        if (!entry.isLocal) return entry
        val id = landed(entry.id)?.entryId ?: return entry
        return entry.copy(id = id)
    }

    private fun landed(localId: String): LandedStart? =
        store.load().landed.firstOrNull { it.owner == owner && it.localEntryId == localId }

    // Recording

    /// Records a start and returns the local entry standing for it. With
    /// `awaitingLocationFor`, it isn't sent until `settleLocation` or that
    /// long, whichever is first.
    fun recordStart(projectId: String?, taskId: String?, at: Instant, awaitingLocationFor: Duration? = null): LocalEntry {
        val entry = LocalEntry.newLocal(projectId, taskId, at)
        append(
            PendingOp(
                kind = PendingOp.Kind.START, at = at, opId = newId(), owner = owner,
                projectId = projectId, taskId = taskId, localEntryId = entry.id,
                awaitingLocationUntil = awaitingLocationFor?.let { now().plus(it) },
            ),
        )
        return entry
    }

    /// Records a stop of `entry`: by the server's id when it has one, or by
    /// the local id its queued start carries.
    fun recordStop(entry: LocalEntry, at: Instant, awaitingLocationFor: Duration? = null) {
        var op = PendingOp(
            kind = PendingOp.Kind.STOP, at = at, opId = newId(), owner = owner,
            entryId = if (entry.isLocal) null else entry.id,
            localEntryId = if (entry.isLocal) entry.id else null,
            awaitingLocationUntil = awaitingLocationFor?.let { now().plus(it) },
        )
        val landed = if (entry.isLocal) landed(entry.id) else null
        if (landed != null) op = op.copy(entryId = landed.entryId, localEntryId = null)
        append(op)
    }

    /// Gives the taps made at `at` their location (or none, if no fix
    /// came) and lets them go.
    fun settleLocation(fix: LocationFix?, tapAt: Instant) {
        store.write(store.read().map { op ->
            // The file keeps times to the millisecond, and the tap's own
            // time may be finer, so they are matched to the millisecond.
            if (op.owner != owner || op.at.toEpochMilli() != tapAt.toEpochMilli() || op.awaitingLocationUntil == null) op
            else op.copy(location = fix, awaitingLocationUntil = null)
        })
    }

    private fun append(op: PendingOp) = store.write(store.read() + op)

    // Replaying

    /// Sends waiting actions in order. One flush at a time: a caller that
    /// arrives while one is running waits for it, then finds nothing left
    /// to send, rather than sending the same actions alongside it.
    suspend fun flush(transport: TimerTransport): FlushResult = flushing.withLock { flushOnce(transport) }

    private suspend fun flushOnce(transport: TimerTransport): FlushResult {
        val result = FlushResult()
        if (!hasPending) {
            result.settled = true
            return result
        }
        if (!isDue) return result

        while (true) {
            val op = pending.firstOrNull() ?: break

            // A stop of an entry whose start is no longer queued. If that
            // start landed, point the stop at it; if not, it never reached
            // the server, so there is nothing to end, and sent bare it
            // would end something else.
            val local = op.localEntryId
            if (op.kind == PendingOp.Kind.STOP && op.entryId == null && local != null &&
                pending.none { it.kind == PendingOp.Kind.START && it.localEntryId == local }
            ) {
                val landed = landed(local)
                if (landed != null) name(local, landed.entryId) else remove(listOf(op.opId))
                continue
            }

            // Its location is still coming. Everything after it waits too,
            // so the server sees taps in the order they were made.
            val until = op.awaitingLocationUntil
            if (until != null && now().isBefore(until)) return result

            val stale = Duration.between(op.at, now()) > FRESH_WINDOW
            var landedEntry: TimeEntry? = null
            val verdict = try {
                landedEntry = when (op.kind) {
                    PendingOp.Kind.START -> transport.start(
                        op.projectId, op.taskId, if (stale) op.at else null, op.opId, op.location,
                    )
                    PendingOp.Kind.STOP -> transport.stop(
                        op.entryId, if (stale) op.at else null, op.opId, op.location,
                    )
                }
                ServerVerdict.Accepted
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Throwable) {
                ServerVerdict.of(error)
            }

            when (verdict) {
                is ServerVerdict.SignedOut -> {
                    result.signedOut = true
                    result.reachedServer = true
                    return result
                }

                is ServerVerdict.Undecided -> {
                    if (verdict.backOff) {
                        backOff()
                        result.reachedServer = true
                    } else {
                        result.unreachable = true
                    }
                    return result
                }

                is ServerVerdict.Accepted -> {
                    result.reachedServer = true
                    progressed()
                    val startedLocal = op.localEntryId
                    if (op.kind == PendingOp.Kind.START && startedLocal != null) {
                        // With an unreadable reply its id is unknown, so its
                        // stops end whatever this device runs.
                        remember(startedLocal, landedEntry?.id)
                        name(startedLocal, landedEntry?.id)
                        landedEntry?.let { result.named[startedLocal] = it }
                    }
                    remove(listOf(op.opId))
                }

                is ServerVerdict.Rejected -> {
                    result.reachedServer = true
                    progressed()
                    result.refused += RefusedOp(op, verdict.message)
                    val settled = mutableListOf(op.opId)
                    val startedLocal = op.localEntryId
                    if (op.kind == PendingOp.Kind.START && startedLocal != null) {
                        // It made no entry, so its stops have nothing to end,
                        // and sent bare they'd end some other one.
                        settled += pending
                            .filter { it.kind == PendingOp.Kind.STOP && it.localEntryId == startedLocal }
                            .map { it.opId }
                    }
                    remove(settled)
                }
            }
        }

        result.settled = true
        return result
    }

    /// Points the stops of an offline-started entry at the server's id for
    /// it, or, when that id is unknown, at whatever this device runs.
    private fun name(localId: String, entryId: String?) {
        store.write(store.read().map { op ->
            if (op.kind != PendingOp.Kind.STOP || op.localEntryId != localId) op
            else op.copy(entryId = entryId, localEntryId = null)
        })
    }

    private fun remember(localId: String, entryId: String?) {
        val file = store.load()
        val cutoff = now().minus(LANDED_MEMORY)
        val kept = file.landed.filter { !it.landedAt.isBefore(cutoff) && it.localEntryId != localId }
        store.save(file.copy(landed = kept + LandedStart(localId, entryId, owner, now())))
    }

    /// Takes these actions out of the queue as it stands now.
    private fun remove(opIds: List<String>) = store.write(store.read().filter { it.opId !in opIds })

    // Backing off

    private fun backOff() {
        attempts += 1
        nextAttemptAt = now().plus(retryDelay(attempts))
    }

    private fun progressed() {
        attempts = 0
        nextAttemptAt = Instant.MIN
    }
}
