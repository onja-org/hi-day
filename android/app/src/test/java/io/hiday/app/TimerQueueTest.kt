package io.hiday.app

import io.hiday.app.FakeTransport.Call
import io.hiday.app.net.ApiError
import io.hiday.app.net.LocationFix
import io.hiday.app.offline.LocalEntry
import io.hiday.app.offline.ServerVerdict
import io.hiday.app.offline.TimerQueue
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Duration
import java.time.Instant

/// The phone's offline queue, held to the rules the desktop's
/// `PendingTimerOps` learned the hard way (ADR-0025), and to the iPhone
/// app's tests (ios/HidayTests/TimerQueueTests.swift) one for one.
class TimerQueueTest {
    private val t0 = Instant.ofEpochSecond(1_800_000_000)
    private var now = t0
    private val store = JsonPendingOpStore()
    private val transport = FakeTransport()

    private fun makeQueue(owner: String = "user:u1|org:o1") = TimerQueue(store, owner) { now }

    private fun Instant.plusSeconds(seconds: Int): Instant = plus(Duration.ofSeconds(seconds.toLong()))

    @Test
    fun aTapSentStraightAwayLetsTheServerClockDecide() = runTest {
        val queue = makeQueue()
        queue.recordStart("p1", null, t0)

        val result = queue.flush(transport)

        assertTrue(result.settled)
        assertEquals(listOf(Call.Start("p1", null)), transport.calls)
        assertFalse(queue.hasPending)
    }

    @Test
    fun aReplayLaterCarriesTheTimeTheButtonWasPressed() = runTest {
        val queue = makeQueue()
        val entry = queue.recordStart("p1", null, t0)
        queue.recordStop(entry, t0.plusSeconds(3600))
        now = t0.plusSeconds(4 * 3600)

        queue.flush(transport)

        assertEquals(listOf(Call.Start("p1", t0), Call.Stop("server-1", t0.plusSeconds(3600))), transport.calls)
    }

    @Test
    fun noConnectionKeepsEverythingAndRetriesAtTheNextChance() = runTest {
        val queue = makeQueue()
        queue.recordStart("p1", null, t0)
        transport.replies += ApiError.Unreachable

        val result = queue.flush(transport)

        assertFalse(result.settled)
        assertTrue(result.unreachable)
        assertEquals(1, queue.pending.size)
        assertTrue("an outage is noticed by the next poll, so no back-off", queue.isDue)
    }

    @Test
    fun aServerAskingToWaitKeepsEverythingAndBacksOff() = runTest {
        val queue = makeQueue()
        queue.recordStart("p1", null, t0)
        transport.replies += ApiError.Refused(503, "Service Unavailable")

        val result = queue.flush(transport)

        assertFalse(result.settled)
        assertTrue("a 503 decides nothing; the hours are not lost", result.refused.isEmpty())
        assertEquals(1, queue.pending.size)
        assertFalse(queue.isDue)
        now = t0.plus(TimerQueue.retryDelay(1))
        assertTrue(queue.isDue)
    }

    @Test
    fun aStopOfAnOfflineStartIsPointedAtTheServersEntryOnceItLands() = runTest {
        val queue = makeQueue()
        val local = queue.recordStart("p1", "t1", t0)
        queue.recordStop(local, t0.plusSeconds(5))

        val result = queue.flush(transport)

        assertEquals(Call.Stop("server-1", null), transport.calls.last())
        assertEquals("server-1", result.named[local.id]?.id)
        assertTrue(result.settled)
    }

    @Test
    fun aRefusedStartTakesItsStopWithItAndIsReported() = runTest {
        val queue = makeQueue()
        val local = queue.recordStart("archived", null, t0)
        queue.recordStop(local, t0.plusSeconds(60))
        transport.replies += ApiError.Refused(403, "This project is archived.")

        val result = queue.flush(transport)

        assertEquals("the stop has nothing to end and is never sent", 1, transport.calls.size)
        assertEquals(listOf("This project is archived."), result.refused.map { it.message })
        assertTrue(result.settled)
        assertFalse(queue.hasPending)
    }

    @Test
    fun aSignedOutAnswerKeepsTheQueueForTheNextLogin() = runTest {
        val queue = makeQueue()
        queue.recordStart("p1", null, t0)
        transport.replies += ApiError.SignedOut("Signed out")

        val result = queue.flush(transport)

        assertTrue(result.signedOut)
        assertEquals(1, queue.pending.size)
    }

    @Test
    fun somebodyElsesQueuedTimeIsNeverSentAndIsDroppedAtSignIn() = runTest {
        makeQueue(owner = "user:u2|org:o1").recordStart("p1", null, t0)
        val mine = makeQueue()

        val result = mine.flush(transport)
        assertTrue(transport.calls.isEmpty())
        assertTrue(result.settled)
        assertEquals(1, store.read().size)

        mine.discardOtherOwners()
        assertTrue(store.read().isEmpty())
    }

    @Test
    fun aStartThatLandedWithAnUnreadableReplyStopsWhateverIsRunning() = runTest {
        val queue = makeQueue()
        val local = queue.recordStart("p1", null, t0)
        queue.recordStop(local, t0)
        transport.replies += ApiError.UnreadableSuccess

        val result = queue.flush(transport)

        assertTrue(result.settled)
        assertEquals(Call.Stop(null, null), transport.calls.last())
    }

    /// The screen can still hold the local id after the start has landed:
    /// a stop tapped mid-flush, or an app reopened from a snapshot saved
    /// before the start was named. That stop must still end the entry.
    @Test
    fun aStopRecordedAfterTheStartLandedStillEndsTheServersEntry() = runTest {
        val queue = makeQueue()
        val local = queue.recordStart("p1", null, t0)
        queue.flush(transport)

        queue.recordStop(local, t0.plusSeconds(60))
        queue.flush(transport)

        assertEquals(Call.Stop("server-1", null), transport.calls.last())
        assertFalse(queue.hasPending)
    }

    @Test
    fun theServersNameForALandedStartOutlivesTheQueueObject() = runTest {
        val local = makeQueue().recordStart("p1", null, t0)
        makeQueue().flush(transport)

        val reopened = makeQueue()
        assertEquals("server-1", reopened.resolve(local).id)
        reopened.recordStop(local, t0.plusSeconds(60))
        reopened.flush(transport)

        assertEquals(Call.Stop("server-1", null), transport.calls.last())
    }

    /// Recorded the instant before the landing is known: the stop already
    /// sits in the queue with the local id when the start is named.
    @Test
    fun aStopRecordedMidFlushStillEndsTheServersEntry() = runTest {
        val queue = makeQueue()
        val local = queue.recordStart("p1", null, t0)
        transport.onStart = { queue.recordStop(local, t0.plusSeconds(1)) }

        queue.flush(transport)
        queue.flush(transport)

        assertEquals(Call.Stop("server-1", null), transport.calls.last())
        assertFalse(queue.hasPending)
    }

    @Test
    fun aStopRecordedAfterAnUnreadableLandingStopsWhateverIsRunning() = runTest {
        val queue = makeQueue()
        val local = queue.recordStart("p1", null, t0)
        transport.replies += ApiError.UnreadableSuccess
        queue.flush(transport)

        queue.recordStop(local, t0.plusSeconds(60))
        queue.flush(transport)

        assertEquals(Call.Stop(null, null), transport.calls.last())
    }

    @Test
    fun aStopOfARefusedStartRecordedLaterIsStillDropped() = runTest {
        val queue = makeQueue()
        val local = queue.recordStart("p1", null, t0)
        transport.replies += ApiError.Refused(422, "Archived")
        queue.flush(transport)

        queue.recordStop(local, t0.plusSeconds(60))
        queue.flush(transport)

        assertEquals("only the refused start was ever sent", 1, transport.calls.size)
        assertFalse(queue.hasPending)
    }

    // Location (ADR-0042): the queue already carries it, for when the
    // Android app records it too.

    private val office = LocationFix(-18.9, 47.5, 12.0)
    private val sixSeconds = Duration.ofSeconds(6)

    @Test
    fun aTapWaitingForItsLocationIsNotSentByAnotherRefresh() = runTest {
        val queue = makeQueue()
        queue.recordStart("p1", null, t0, awaitingLocationFor = sixSeconds)

        val result = queue.flush(transport)

        assertTrue(transport.calls.isEmpty())
        assertFalse(result.settled)
        assertFalse("waiting for a fix is not an outage", result.unreachable)
    }

    @Test
    fun aTapGoesWithItsLocationOnceTheFixArrives() = runTest {
        val queue = makeQueue()
        val entry = queue.recordStart("p1", null, t0, awaitingLocationFor = sixSeconds)
        queue.recordStop(entry, t0.plusSeconds(1), awaitingLocationFor = sixSeconds)

        queue.settleLocation(office, t0)
        queue.flush(transport)

        assertEquals("the stop still waits for its own fix", listOf(Call.Start("p1", null)), transport.calls)
        assertEquals(listOf(office), transport.locations)
    }

    @Test
    fun aFixFindsItsTapThoughTheFileKeepsOnlyMilliseconds() = runTest {
        // A phone's clock is finer than the file, which keeps milliseconds.
        val tappedAt = t0.plusNanos(123_456_789)
        val queue = makeQueue()
        queue.recordStart("p1", null, tappedAt, awaitingLocationFor = sixSeconds)

        queue.settleLocation(office, tappedAt)
        queue.flush(transport)

        assertEquals(listOf(Call.Start("p1", null)), transport.calls)
        assertEquals(listOf(office), transport.locations)
    }

    @Test
    fun aTapWhoseFixNeverCameGoesWithoutOneAfterTheWait() = runTest {
        val queue = makeQueue()
        queue.recordStart("p1", null, t0, awaitingLocationFor = sixSeconds)
        now = t0.plusSeconds(7)

        queue.flush(transport)

        assertEquals(1, transport.calls.size)
        assertEquals(listOf<LocationFix?>(null), transport.locations)
    }

    @Test
    fun noFixSettlesTheTapWithoutALocation() = runTest {
        val queue = makeQueue()
        queue.recordStart("p1", null, t0, awaitingLocationFor = sixSeconds)

        queue.settleLocation(null, t0)
        queue.flush(transport)

        assertEquals(listOf<LocationFix?>(null), transport.locations)
        assertFalse(queue.hasPending)
    }

    @Test
    fun aStopWhoseStartNeverReachedTheServerIsDropped() = runTest {
        val queue = makeQueue()
        queue.recordStop(LocalEntry.newLocal("p1", null, t0), t0)

        val result = queue.flush(transport)

        assertTrue("sent bare it would end some other entry", transport.calls.isEmpty())
        assertTrue(result.settled)
    }

    @Test
    fun aStopOfAServerEntryNamesIt() = runTest {
        val queue = makeQueue()
        queue.recordStop(LocalEntry("entry-9", "p1", null, t0), t0)

        queue.flush(transport)

        assertEquals(listOf(Call.Stop("entry-9", null)), transport.calls)
    }

    @Test
    fun everyReplayReusesTheSameOperationId() = runTest {
        val queue = makeQueue()
        queue.recordStart("p1", null, t0)
        transport.replies += ApiError.Unreachable
        queue.flush(transport)
        queue.flush(transport)

        assertEquals(2, transport.opIds.size)
        assertEquals(1, transport.opIds.toSet().size)
    }

    @Test
    fun twoFlushesAtOnceSendEachActionOnce() = runTest {
        val queue = makeQueue()
        queue.recordStart("p1", null, t0)

        val first = async { queue.flush(transport) }
        val second = async { queue.flush(transport) }
        first.await()
        second.await()

        assertEquals(1, transport.calls.size)
    }

    /// What takes an action out of the queue, and what only delays it.
    @Test
    fun onlyTheAllowlistedStatusesAreVerdicts() {
        for (status in listOf(400, 403, 404, 409, 410, 422)) {
            assertEquals(ServerVerdict.Rejected("no"), ServerVerdict.of(ApiError.Refused(status, "no")))
        }
        for (status in listOf(408, 429, 500, 502, 503)) {
            assertEquals(ServerVerdict.Undecided(backOff = true), ServerVerdict.of(ApiError.Refused(status, "no")))
        }
        assertEquals(ServerVerdict.Undecided(backOff = false), ServerVerdict.of(ApiError.Unreachable))
        assertEquals(ServerVerdict.SignedOut, ServerVerdict.of(ApiError.SignedOut("x")))
    }
}
