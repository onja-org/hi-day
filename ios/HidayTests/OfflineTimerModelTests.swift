import XCTest
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import Hiday

/// Every request fails at once as "can't connect", as with no signal — and
/// without touching the network, so the result never depends on the machine.
final class NoSignal: URLProtocol {
    static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [NoSignal.self]
        return URLSession(configuration: configuration)
    }()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
    }
    override func stopLoading() {}
}

/// The screen's model with no server to reach: taps still take effect, are
/// kept, and are still there when the app is opened again.
@MainActor
final class OfflineTimerModelTests: XCTestCase {
    private let session = StoredSession(
        serverURL: URL(string: "https://hiday.test")!,
        deviceId: "d1", deviceToken: "token", userId: "u1", organisationId: "o1",
        email: "someone@acme.test", name: "Someone", organisationName: "Acme")
    private let project = Project(id: "p1", name: "Website", colour: "teal", taskCount: 0)

    private func makeModel(queue: PendingOpStore, snapshots: SnapshotStore) -> TimerModel {
        let model = TimerModel(
            session: session, queueStore: queue, snapshots: snapshots, urlSession: NoSignal.session)
        model.asksForNotificationPermission = false
        return model
    }

    func testAStartWithNoSignalRunsAtOnceAndWaitsToSync() async {
        let model = makeModel(queue: MemoryPendingOpStore(), snapshots: MemorySnapshotStore())

        await model.start(project: project, task: nil)

        XCTAssertEqual(model.running?.projectId, "p1")
        XCTAssertEqual(model.running?.isLocal, true)
        XCTAssertEqual(model.pendingCount, 1)
        XCTAssertFalse(model.isReachable)
        XCTAssertNotNil(model.connectionNotice())
        XCTAssertTrue(model.clock.isTicking)
    }

    func testTheRunningTimerAndWaitingTapsSurviveReopeningTheApp() async {
        let queue = MemoryPendingOpStore()
        let snapshots = MemorySnapshotStore()
        let model = makeModel(queue: queue, snapshots: snapshots)
        await model.start(project: project, task: nil)

        let reopened = makeModel(queue: queue, snapshots: snapshots)

        XCTAssertEqual(reopened.running, model.running)
        XCTAssertEqual(reopened.pendingCount, 1)
        XCTAssertEqual(reopened.resumeProject, nil, "the project list itself was never loaded")
    }

    func testAStopWithNoSignalEndsTheTimerAndKeepsBothTaps() async {
        let model = makeModel(queue: MemoryPendingOpStore(), snapshots: MemorySnapshotStore())
        await model.start(project: project, task: nil)

        await model.stop()

        XCTAssertNil(model.running)
        XCTAssertEqual(model.pendingCount, 2)
        XCTAssertFalse(model.clock.isTicking)
    }

    func testAnotherPersonsCachedScreenIsNotShown() async {
        let snapshots = MemorySnapshotStore()
        let model = makeModel(queue: MemoryPendingOpStore(), snapshots: snapshots)
        await model.start(project: project, task: nil)

        let someoneElse = StoredSession(
            serverURL: session.serverURL, deviceId: "d1", deviceToken: "other",
            userId: "u2", organisationId: "o1", email: "other@acme.test",
            name: "Other", organisationName: "Acme")
        let theirs = TimerModel(
            session: someoneElse, queueStore: MemoryPendingOpStore(), snapshots: snapshots,
            urlSession: NoSignal.session)

        XCTAssertNil(theirs.running)
        XCTAssertFalse(theirs.isLoaded)
    }
}
