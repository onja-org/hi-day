import XCTest
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import Hiday

/// Every request fails at once as "can't connect", as with no signal, and
/// never reaches URLSession (whose Linux build can hang under these tests).
let noSignal: APIClient.Load = { _ in throw URLError(.cannotConnectToHost) }

/// The screen's model with no server to reach: taps still take effect, are
/// kept, and are still there when the app is opened again.
@MainActor
final class OfflineTimerModelTests: XCTestCase {
    private let session = StoredSession(
        serverURL: URL(string: "https://hiday.test")!,
        deviceId: "d1", deviceToken: "token", userId: "u1", organisationId: "o1",
        email: "someone@acme.test", name: "Someone", organisationName: "Acme")
    private let project = Project(id: "p1", name: "Website", colour: "teal", taskCount: 0)

    private func makeModel(
        queue: PendingOpStore, snapshots: SnapshotStore, locator: FakeLocator? = nil,
        surfaces: FakeSurfaces? = nil
    ) -> TimerModel {
        let model = TimerModel(
            session: session, queueStore: queue, snapshots: snapshots, load: noSignal,
            locator: locator ?? FakeLocator(), surfaces: surfaces ?? FakeSurfaces())
        model.asksForNotificationPermission = false
        return model
    }

    /// A screen last saved by an organisation that records location.
    private func snapshotTrackingLocation() -> MemorySnapshotStore {
        let snapshots = MemorySnapshotStore()
        snapshots.save(OfflineSnapshot(
            owner: session.owner, savedAt: .now, projectsEnabled: true, projects: [project],
            allowedApps: "all", timezone: nil, webAppURL: nil, disclosureText: nil,
            dayStart: .distantFuture, clock: TimerClock(), todayEntries: [], running: nil,
            elsewhereRunning: false, lastHeardFromServer: nil, lastProjectId: nil, lastTaskId: nil,
            locationTracking: true, jobSites: []))
        return snapshots
    }

    // MARK: Location (ADR-0042)

    func testATapCarriesWhereThePhoneWas() async {
        let queue = MemoryPendingOpStore()
        let locator = FakeLocator()
        locator.fix = LocationFix(latitude: -18.9, longitude: 47.5, accuracyMeters: 10)
        let model = makeModel(queue: queue, snapshots: snapshotTrackingLocation(), locator: locator)

        await model.start(project: project, task: nil)

        XCTAssertEqual(queue.read().first?.location, locator.fix)
        XCTAssertNil(queue.read().first?.awaitingLocationUntil, "settled, so it can go")
        XCTAssertNotNil(model.locationNotice)
    }

    func testNoLocationIsTakenWhenThePersonSaidNo() async {
        let queue = MemoryPendingOpStore()
        let locator = FakeLocator()
        locator.isAuthorized = false
        locator.isDenied = true
        let model = makeModel(queue: queue, snapshots: snapshotTrackingLocation(), locator: locator)

        await model.start(project: project, task: nil)

        XCTAssertEqual(locator.fixesAsked, 0)
        XCTAssertNil(queue.read().first?.location)
        XCTAssertNil(queue.read().first?.awaitingLocationUntil)
        XCTAssertEqual(model.locationNotice?.contains("Settings"), true)
    }

    func testNoLocationIsTakenWhenTheOrganisationDoesntRecordIt() async {
        let queue = MemoryPendingOpStore()
        let locator = FakeLocator()
        let model = makeModel(queue: queue, snapshots: MemorySnapshotStore(), locator: locator)

        await model.start(project: project, task: nil)

        XCTAssertEqual(locator.fixesAsked, 0)
        XCTAssertNil(queue.read().first?.location)
        XCTAssertNil(model.locationNotice)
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
            load: noSignal, locator: FakeLocator(), surfaces: FakeSurfaces())

        XCTAssertNil(theirs.running)
        XCTAssertFalse(theirs.isLoaded)
    }
}

@MainActor
final class FakeLocator: Locating {
    var isAuthorized = true
    var isDenied = false
    var lastFix: LocationFix?
    var fix: LocationFix?
    private(set) var fixesAsked = 0

    func requestPermission() {}

    func currentFix(timeout: TimeInterval) async -> LocationFix? {
        fixesAsked += 1
        return fix
    }
}

@MainActor
final class FakeSurfaces: TimerSurfacing {
    private(set) var shown: [TimerGlance] = []
    private(set) var cleared = 0

    func show(_ glance: TimerGlance) { shown.append(glance) }
    func clear() { cleared += 1 }
}
