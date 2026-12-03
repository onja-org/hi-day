import XCTest
@testable import Hiday

/// What the widget and the Lock Screen show, worked out without WidgetKit.
final class TimerGlanceTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func glance(
        state: TimerGlance.State = .idle, label: String? = nil, runningSince: Date? = nil,
        today: Double = 3600, asOf: Date? = nil, ticking: Bool = false, dayEndsIn: TimeInterval = 6 * 3600
    ) -> TimerGlance {
        TimerGlance(
            state: state, label: label, colour: nil, runningSince: runningSince,
            todaySeconds: today, todayAsOf: asOf ?? now, todayTicking: ticking,
            dayEndsAt: now.addingTimeInterval(dayEndsIn), resumeLabel: nil, canResume: true)
    }

    func testTodayGrowsOnlyWhileTicking() {
        XCTAssertEqual(glance(ticking: true).todaySeconds(at: now.addingTimeInterval(60)), 3660)
        XCTAssertEqual(glance(ticking: false).todaySeconds(at: now.addingTimeInterval(60)), 3600)
    }

    func testTodayStartsAgainWhenTheDayEnds() {
        let idle = glance(ticking: false, dayEndsIn: 60)
        XCTAssertEqual(idle.todaySeconds(at: now.addingTimeInterval(120)), 0, "yesterday's total isn't today's")
        let running = glance(ticking: true, dayEndsIn: 60)
        XCTAssertEqual(running.todaySeconds(at: now.addingTimeInterval(120)), 60, "counts from midnight")
        XCTAssertEqual(running.todayCountingFrom(at: now.addingTimeInterval(120)), now.addingTimeInterval(60))
    }

    func testACountingTotalCountsFromWhenItWouldHaveReadZero() {
        XCTAssertEqual(glance(ticking: true).todayCountingFrom(at: now), now.addingTimeInterval(-3600))
        XCTAssertNil(glance(ticking: false).todayCountingFrom(at: now))
    }

    func testAPollAMomentLaterIsNotWorthARedraw() {
        // Read 15s later, the total 15.4s higher: the same counting clock.
        let earlier = glance(ticking: true)
        let later = glance(today: 3615.4, asOf: now.addingTimeInterval(15), ticking: true)
        XCTAssertFalse(later.differsMeaningfully(from: earlier))
    }

    func testATotalCorrectedByTheServerIsRedrawn() {
        let earlier = glance(ticking: true)
        let corrected = glance(today: 3600 + 15 + 600, asOf: now.addingTimeInterval(15), ticking: true)
        XCTAssertTrue(corrected.differsMeaningfully(from: earlier))
    }

    func testAStartOrStopIsRedrawn() {
        let idle = glance()
        let running = glance(state: .running, label: "Website", runningSince: now, ticking: true)
        XCTAssertTrue(running.differsMeaningfully(from: idle))
        XCTAssertTrue(idle.differsMeaningfully(from: running))
    }
}

final class LiveActivityPlanTests: XCTestCase {
    private let since = Date(timeIntervalSince1970: 1_800_000_000)

    private func running(since: Date) -> TimerGlance {
        TimerGlance(
            state: .running, label: "Website", colour: "teal", runningSince: since,
            todaySeconds: 0, todayAsOf: since, todayTicking: true,
            dayEndsAt: since.addingTimeInterval(3600), resumeLabel: nil, canResume: true)
    }

    private var idle: TimerGlance {
        var glance = running(since: since)
        glance.state = .idle
        glance.runningSince = nil
        return glance
    }

    func testANewRunStartsOne() {
        XCTAssertEqual(LiveActivityPlan.step(for: running(since: since), hasActivity: false, startedRunSince: nil), .start)
    }

    func testTheSameRunIsUpdated() {
        XCTAssertEqual(LiveActivityPlan.step(for: running(since: since), hasActivity: true, startedRunSince: since), .update)
    }

    func testAnOfflineStartNamedByTheServerKeepsItsActivity() {
        let serverStart = since.addingTimeInterval(1.7)
        XCTAssertEqual(LiveActivityPlan.step(for: running(since: serverStart), hasActivity: true, startedRunSince: since), .update)
    }

    func testOneThePersonSwipedAwayIsNotPutBack() {
        XCTAssertEqual(LiveActivityPlan.step(for: running(since: since), hasActivity: false, startedRunSince: since), .nothing)
    }

    func testADifferentRunReplacesTheOneShowing() {
        let later = since.addingTimeInterval(3600)
        XCTAssertEqual(LiveActivityPlan.step(for: running(since: later), hasActivity: true, startedRunSince: since), .replace)
        XCTAssertEqual(LiveActivityPlan.step(for: running(since: later), hasActivity: false, startedRunSince: since), .start)
    }

    func testStoppingEndsItAndForgetsTheRun() {
        XCTAssertEqual(LiveActivityPlan.step(for: idle, hasActivity: true, startedRunSince: since), .end)
        XCTAssertEqual(LiveActivityPlan.step(for: idle, hasActivity: false, startedRunSince: since), .end,
                       "so a quick restart gets a new one")
        XCTAssertEqual(LiveActivityPlan.step(for: idle, hasActivity: false, startedRunSince: nil), .nothing)
        XCTAssertEqual(LiveActivityPlan.step(for: nil, hasActivity: true, startedRunSince: since), .end)
    }
}

/// The timer screen and the Lock Screen / widget buttons share one model.
@MainActor
final class TimerHubTests: XCTestCase {
    private func session(token: String) -> StoredSession {
        StoredSession(
            serverURL: URL(string: "https://hiday.test")!, deviceId: "d1", deviceToken: token,
            userId: "u1", organisationId: "o1", email: "someone@acme.test", name: "Someone",
            organisationName: "Acme")
    }

    private let project = Project(id: "p1", name: "Website", colour: "teal", taskCount: 0)

    private func snapshots(lastProjectId: String?, allowedApps: String = "all") -> MemorySnapshotStore {
        let store = MemorySnapshotStore()
        store.save(OfflineSnapshot(
            owner: session(token: "t1").owner, savedAt: .now, projectsEnabled: true, projects: [project],
            allowedApps: allowedApps, timezone: nil, webAppURL: nil, disclosureText: nil,
            dayStart: .distantFuture, clock: TimerClock(), todayEntries: [], running: nil,
            elsewhereRunning: false, lastHeardFromServer: nil, lastProjectId: lastProjectId,
            lastTaskId: nil, locationTracking: false, jobSites: []))
        return store
    }

    private func hub(
        signedIn: StoredSession?, snapshots: MemorySnapshotStore? = nil,
        surfaces: FakeSurfaces? = nil, queue: MemoryPendingOpStore? = nil
    ) -> TimerHub {
        let snapshots = snapshots ?? MemorySnapshotStore()
        let surfaces = surfaces ?? FakeSurfaces()
        let queue = queue ?? MemoryPendingOpStore()
        return TimerHub(
            makeModel: { session in
                let model = TimerModel(
                    session: session, queueStore: queue, snapshots: snapshots, load: noSignal,
                    locator: FakeLocator(), surfaces: surfaces)
                model.asksForNotificationPermission = false
                return model
            },
            loadSession: { signedIn })
    }

    func testTheScreenAndTheButtonsGetTheSameModel() async {
        let hub = hub(signedIn: session(token: "t1"))
        let screens = hub.model(for: session(token: "t1"))
        XCTAssertTrue(hub.signedInModel() === screens)
        XCTAssertTrue(hub.model(for: session(token: "t1")) === screens)
    }

    func testANewSignInGetsANewModel() async {
        let hub = hub(signedIn: nil)
        let first = hub.model(for: session(token: "t1"))
        XCTAssertFalse(hub.model(for: session(token: "t2")) === first)
    }

    func testAButtonWithTheAppClosedMakesTheModelFromTheSavedSession() async {
        XCTAssertNotNil(hub(signedIn: session(token: "t1")).signedInModel())
        XCTAssertNil(hub(signedIn: nil).signedInModel(), "nobody signed in: the button does nothing")
    }

    func testStopFromTheLockScreenGoesThroughTheQueue() async {
        let queue = MemoryPendingOpStore()
        let hub = hub(signedIn: session(token: "t1"), queue: queue)
        let model = hub.model(for: session(token: "t1"))
        await model.start(project: project, task: nil)

        await TimerIntentHandler.stop(hub: hub)

        XCTAssertNil(model.running)
        XCTAssertEqual(queue.read().map(\.kind), [.start, .stop])
    }

    func testStartFromTheWidgetPicksUpTheLastProject() async {
        let queue = MemoryPendingOpStore()
        let hub = hub(signedIn: session(token: "t1"), snapshots: snapshots(lastProjectId: "p1"), queue: queue)

        await TimerIntentHandler.resume(hub: hub)

        XCTAssertEqual(hub.model?.running?.projectId, "p1")
        XCTAssertEqual(queue.read().map(\.kind), [.start])
    }

    func testTheWidgetCantStartWhatOnlyTheAppCanChoose() async {
        for (lastProjectId, allowedApps) in [(nil, "all"), ("p1", "desktop_only")] as [(String?, String)] {
            let queue = MemoryPendingOpStore()
            let hub = hub(
                signedIn: session(token: "t1"),
                snapshots: snapshots(lastProjectId: lastProjectId, allowedApps: allowedApps), queue: queue)

            await TimerIntentHandler.resume(hub: hub)

            XCTAssertNil(hub.model?.running)
            XCTAssertTrue(queue.read().isEmpty)
            XCTAssertEqual(hub.model?.glance.canResume, false)
        }
    }

    func testTheWidgetIsRedrawnForATapButNotForNothing() async {
        let surfaces = FakeSurfaces()
        let hub = hub(signedIn: session(token: "t1"), snapshots: snapshots(lastProjectId: "p1"), surfaces: surfaces)
        let model = hub.model(for: session(token: "t1"))
        let before = surfaces.shown.count

        await model.start(project: project, task: nil)
        XCTAssertEqual(surfaces.shown.last?.state, .running)
        XCTAssertEqual(surfaces.shown.last?.label, "Website")
        XCTAssertEqual(surfaces.shown.last?.runningSince, model.running?.startedAt)

        let afterStart = surfaces.shown.count
        XCTAssertGreaterThan(afterStart, before)
        model.showGlance()
        XCTAssertEqual(surfaces.shown.count, afterStart, "nothing changed")
        model.showGlance(force: true)
        XCTAssertEqual(surfaces.shown.count, afterStart + 1, "on screen: shown again")

        await model.stop()
        XCTAssertEqual(surfaces.shown.last?.state, .idle)
        XCTAssertEqual(surfaces.shown.last?.resumeLabel, "Website")
    }
}
