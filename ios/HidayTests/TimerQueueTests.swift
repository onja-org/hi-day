import XCTest
@testable import Hiday

/// The phone's offline queue, held to the rules the desktop's
/// `PendingTimerOps` learned the hard way (ADR-0025).
@MainActor
final class TimerQueueTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    private var now = Date(timeIntervalSince1970: 1_800_000_000)
    private var store = MemoryPendingOpStore()
    private var transport = FakeTransport()

    private func makeQueue(owner: String = "user:u1|org:o1") -> TimerQueue {
        TimerQueue(store: store, owner: owner, now: { [unowned self] in self.now })
    }

    override func setUp() async throws {
        now = t0
        store = MemoryPendingOpStore()
        transport = FakeTransport()
    }

    func testATapSentStraightAwayLetsTheServerClockDecide() async {
        let queue = makeQueue()
        _ = queue.recordStart(projectId: "p1", taskId: nil, at: t0)

        let result = await queue.flush(using: transport)

        XCTAssertTrue(result.settled)
        XCTAssertEqual(transport.calls, [.start(projectId: "p1", startedAt: nil)])
        XCTAssertFalse(queue.hasPending)
    }

    func testAReplayLaterCarriesTheTimeTheButtonWasPressed() async {
        let queue = makeQueue()
        let entry = queue.recordStart(projectId: "p1", taskId: nil, at: t0)
        queue.recordStop(of: entry, at: t0.addingTimeInterval(3600))
        now = t0.addingTimeInterval(4 * 3600)

        _ = await queue.flush(using: transport)

        XCTAssertEqual(transport.calls, [
            .start(projectId: "p1", startedAt: t0),
            .stop(entryId: "server-1", endedAt: t0.addingTimeInterval(3600)),
        ])
    }

    func testNoConnectionKeepsEverythingAndRetriesAtTheNextChance() async {
        let queue = makeQueue()
        _ = queue.recordStart(projectId: "p1", taskId: nil, at: t0)
        transport.replies = [.failure(.unreachable)]

        let result = await queue.flush(using: transport)

        XCTAssertFalse(result.settled)
        XCTAssertTrue(result.unreachable)
        XCTAssertEqual(queue.pending.count, 1)
        XCTAssertTrue(queue.isDue, "an outage is noticed by the next poll, so no back-off")
    }

    func testAServerAskingToWaitKeepsEverythingAndBacksOff() async {
        let queue = makeQueue()
        _ = queue.recordStart(projectId: "p1", taskId: nil, at: t0)
        transport.replies = [.failure(.refused(status: 503, message: "Service Unavailable"))]

        let result = await queue.flush(using: transport)

        XCTAssertFalse(result.settled)
        XCTAssertTrue(result.refused.isEmpty, "a 503 decides nothing; the hours are not lost")
        XCTAssertEqual(queue.pending.count, 1)
        XCTAssertFalse(queue.isDue)
        now = t0.addingTimeInterval(TimerQueue.retryDelay(attempts: 1))
        XCTAssertTrue(queue.isDue)
    }

    func testAStopOfAnOfflineStartIsPointedAtTheServersEntryOnceItLands() async {
        let queue = makeQueue()
        let local = queue.recordStart(projectId: "p1", taskId: "t1", at: t0)
        queue.recordStop(of: local, at: t0.addingTimeInterval(5))

        let result = await queue.flush(using: transport)

        XCTAssertEqual(transport.calls.last, .stop(entryId: "server-1", endedAt: nil))
        XCTAssertEqual(result.named[local.id]?.id, "server-1")
        XCTAssertTrue(result.settled)
    }

    func testARefusedStartTakesItsStopWithItAndIsReported() async {
        let queue = makeQueue()
        let local = queue.recordStart(projectId: "archived", taskId: nil, at: t0)
        queue.recordStop(of: local, at: t0.addingTimeInterval(60))
        transport.replies = [.failure(.refused(status: 403, message: "This project is archived."))]

        let result = await queue.flush(using: transport)

        XCTAssertEqual(transport.calls.count, 1, "the stop has nothing to end and is never sent")
        XCTAssertEqual(result.refused.map(\.message), ["This project is archived."])
        XCTAssertTrue(result.settled)
        XCTAssertFalse(queue.hasPending)
    }

    func testASignedOutAnswerKeepsTheQueueForTheNextLogin() async {
        let queue = makeQueue()
        _ = queue.recordStart(projectId: "p1", taskId: nil, at: t0)
        transport.replies = [.failure(.signedOut("Signed out"))]

        let result = await queue.flush(using: transport)

        XCTAssertTrue(result.signedOut)
        XCTAssertEqual(queue.pending.count, 1)
    }

    func testSomebodyElsesQueuedTimeIsNeverSentAndIsDroppedAtSignIn() async {
        let theirs = makeQueue(owner: "user:u2|org:o1")
        _ = theirs.recordStart(projectId: "p1", taskId: nil, at: t0)
        let mine = makeQueue()

        let result = await mine.flush(using: transport)
        XCTAssertTrue(transport.calls.isEmpty)
        XCTAssertTrue(result.settled)
        XCTAssertEqual(store.read().count, 1)

        mine.discardOtherOwners()
        XCTAssertTrue(store.read().isEmpty)
    }

    func testAStartThatLandedWithAnUnreadableReplyStopsWhateverIsRunning() async {
        let queue = makeQueue()
        let local = queue.recordStart(projectId: "p1", taskId: nil, at: t0)
        queue.recordStop(of: local, at: t0)
        transport.replies = [.failure(.unreadableSuccess)]

        let result = await queue.flush(using: transport)

        XCTAssertTrue(result.settled)
        XCTAssertEqual(transport.calls.last, .stop(entryId: nil, endedAt: nil))
    }

    /// The screen can still hold the local id after the start has landed —
    /// a stop tapped mid-flush, or an app reopened from a snapshot saved
    /// before the start was named. That stop must still end the entry.
    func testAStopRecordedAfterTheStartLandedStillEndsTheServersEntry() async {
        let queue = makeQueue()
        let local = queue.recordStart(projectId: "p1", taskId: nil, at: t0)
        _ = await queue.flush(using: transport)

        queue.recordStop(of: local, at: t0.addingTimeInterval(60))
        _ = await queue.flush(using: transport)

        XCTAssertEqual(transport.calls.last, .stop(entryId: "server-1", endedAt: nil))
        XCTAssertFalse(queue.hasPending)
    }

    func testTheServersNameForALandedStartOutlivesTheQueueObject() async {
        let local = makeQueue().recordStart(projectId: "p1", taskId: nil, at: t0)
        _ = await makeQueue().flush(using: transport)

        let reopened = makeQueue()
        XCTAssertEqual(reopened.resolve(local).id, "server-1")
        reopened.recordStop(of: local, at: t0.addingTimeInterval(60))
        _ = await reopened.flush(using: transport)

        XCTAssertEqual(transport.calls.last, .stop(entryId: "server-1", endedAt: nil))
    }

    /// Recorded the instant before the landing is known: the stop already
    /// sits in the queue with the local id when the start is named.
    func testAStopRecordedMidFlushStillEndsTheServersEntry() async {
        let queue = makeQueue()
        let local = queue.recordStart(projectId: "p1", taskId: nil, at: t0)
        transport.onStart = { queue.recordStop(of: local, at: self.t0.addingTimeInterval(1)) }

        _ = await queue.flush(using: transport)
        _ = await queue.flush(using: transport)

        XCTAssertEqual(transport.calls.last, .stop(entryId: "server-1", endedAt: nil))
        XCTAssertFalse(queue.hasPending)
    }

    func testAStopRecordedAfterAnUnreadableLandingStopsWhateverIsRunning() async {
        let queue = makeQueue()
        let local = queue.recordStart(projectId: "p1", taskId: nil, at: t0)
        transport.replies = [.failure(.unreadableSuccess)]
        _ = await queue.flush(using: transport)

        queue.recordStop(of: local, at: t0.addingTimeInterval(60))
        _ = await queue.flush(using: transport)

        XCTAssertEqual(transport.calls.last, .stop(entryId: nil, endedAt: nil))
    }

    func testAStopOfARefusedStartRecordedLaterIsStillDropped() async {
        let queue = makeQueue()
        let local = queue.recordStart(projectId: "p1", taskId: nil, at: t0)
        transport.replies = [.failure(.refused(status: 422, message: "Archived"))]
        _ = await queue.flush(using: transport)

        queue.recordStop(of: local, at: t0.addingTimeInterval(60))
        _ = await queue.flush(using: transport)

        XCTAssertEqual(transport.calls.count, 1, "only the refused start was ever sent")
        XCTAssertFalse(queue.hasPending)
    }

    // MARK: Location (ADR-0042)

    private let office = LocationFix(latitude: -18.9, longitude: 47.5, accuracyMeters: 12)

    func testATapWaitingForItsLocationIsNotSentByAnotherRefresh() async {
        let queue = makeQueue()
        _ = queue.recordStart(projectId: "p1", taskId: nil, at: t0, awaitingLocationFor: 6)

        let result = await queue.flush(using: transport)

        XCTAssertTrue(transport.calls.isEmpty)
        XCTAssertFalse(result.settled)
        XCTAssertFalse(result.unreachable, "waiting for a fix is not an outage")
    }

    func testATapGoesWithItsLocationOnceTheFixArrives() async {
        let queue = makeQueue()
        let entry = queue.recordStart(projectId: "p1", taskId: nil, at: t0, awaitingLocationFor: 6)
        queue.recordStop(of: entry, at: t0.addingTimeInterval(1), awaitingLocationFor: 6)

        queue.settleLocation(office, forTapAt: t0)
        _ = await queue.flush(using: transport)

        XCTAssertEqual(transport.calls, [.start(projectId: "p1", startedAt: nil)],
                       "the stop still waits for its own fix, so nothing overtakes it")
        XCTAssertEqual(transport.locations, [office])
    }

    func testATapWhoseFixNeverCameGoesWithoutOneAfterTheWait() async {
        let queue = makeQueue()
        _ = queue.recordStart(projectId: "p1", taskId: nil, at: t0, awaitingLocationFor: 6)
        now = t0.addingTimeInterval(7)

        _ = await queue.flush(using: transport)

        XCTAssertEqual(transport.calls.count, 1)
        XCTAssertEqual(transport.locations, [nil])
    }

    func testNoFixSettlesTheTapWithoutALocation() async {
        let queue = makeQueue()
        _ = queue.recordStart(projectId: "p1", taskId: nil, at: t0, awaitingLocationFor: 6)

        queue.settleLocation(nil, forTapAt: t0)
        _ = await queue.flush(using: transport)

        XCTAssertEqual(transport.locations, [nil])
        XCTAssertFalse(queue.hasPending)
    }

    func testAStopWhoseStartNeverReachedTheServerIsDropped() async {
        let queue = makeQueue()
        let local = LocalEntry.newLocal(projectId: "p1", taskId: nil, startedAt: t0)
        queue.recordStop(of: local, at: t0)

        let result = await queue.flush(using: transport)

        XCTAssertTrue(transport.calls.isEmpty, "sent bare it would end some other entry")
        XCTAssertTrue(result.settled)
    }

    func testAStopOfAServerEntryNamesIt() async {
        let queue = makeQueue()
        let entry = LocalEntry(id: "entry-9", projectId: "p1", taskId: nil, startedAt: t0)
        queue.recordStop(of: entry, at: t0)

        _ = await queue.flush(using: transport)

        XCTAssertEqual(transport.calls, [.stop(entryId: "entry-9", endedAt: nil)])
    }

    func testEveryReplayReusesTheSameOperationId() async {
        let queue = makeQueue()
        _ = queue.recordStart(projectId: "p1", taskId: nil, at: t0)
        transport.replies = [.failure(.unreachable)]
        _ = await queue.flush(using: transport)
        _ = await queue.flush(using: transport)

        XCTAssertEqual(transport.opIds.count, 2)
        XCTAssertEqual(Set(transport.opIds).count, 1)
    }

    func testTwoFlushesAtOnceSendEachActionOnce() async {
        let queue = makeQueue()
        _ = queue.recordStart(projectId: "p1", taskId: nil, at: t0)

        async let first = queue.flush(using: transport)
        async let second = queue.flush(using: transport)
        _ = await (first, second)

        XCTAssertEqual(transport.calls.count, 1)
    }
}

/// What takes an action out of the queue, and what only delays it.
final class ServerVerdictTests: XCTestCase {
    func testOnlyTheAllowlistedStatusesAreVerdicts() {
        for status in [400, 403, 404, 409, 410, 422] {
            XCTAssertEqual(ServerVerdict.of(APIError.refused(status: status, message: "no")), .rejected("no"))
        }
        for status in [408, 429, 500, 502, 503] {
            XCTAssertEqual(ServerVerdict.of(APIError.refused(status: status, message: "no")), .undecided(backOff: true))
        }
        XCTAssertEqual(ServerVerdict.of(APIError.unreachable), .undecided(backOff: false))
        XCTAssertEqual(ServerVerdict.of(APIError.signedOut("x")), .signedOut)
    }
}

/// Records what the queue sends; answers from `replies`, then with success.
final class FakeTransport: TimerTransport {
    enum Call: Equatable {
        case start(projectId: String?, startedAt: Date?)
        case stop(entryId: String?, endedAt: Date?)
    }

    var calls: [Call] = []
    var opIds: [String] = []
    var locations: [LocationFix?] = []
    var replies: [Result<Void, APIError>] = []
    /// Runs while a start is "on the wire", for taps made mid-flush.
    var onStart: (@MainActor () -> Void)?
    private var created = 0

    func start(
        projectId: String?, taskId: String?, startedAt: Date?, opId: String, location: LocationFix?
    ) async throws -> TimeEntry {
        calls.append(.start(projectId: projectId, startedAt: startedAt))
        opIds.append(opId)
        locations.append(location)
        if let onStart {
            self.onStart = nil
            await onStart()
        }
        try nextReply()
        created += 1
        return TimeEntry(id: "server-\(created)", projectId: projectId, taskId: taskId, startedAt: startedAt ?? .now)
    }

    func stop(entryId: String?, endedAt: Date?, opId: String, location: LocationFix?) async throws -> TimeEntry {
        calls.append(.stop(entryId: entryId, endedAt: endedAt))
        opIds.append(opId)
        locations.append(location)
        try nextReply()
        return TimeEntry(id: entryId ?? "running", projectId: nil, taskId: nil, startedAt: .now, endedAt: endedAt ?? .now)
    }

    private func nextReply() throws {
        guard !replies.isEmpty else { return }
        if case .failure(let error) = replies.removeFirst() { throw error }
    }
}
