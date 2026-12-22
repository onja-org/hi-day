import XCTest
@testable import Hiday

final class LocationFixTests: XCTestCase {
    func testAUsableFixIsKept() {
        XCTAssertEqual(
            LocationFix.usable(latitude: -18.9, longitude: 47.5, accuracyMeters: 8),
            LocationFix(latitude: -18.9, longitude: 47.5, accuracyMeters: 8))
    }

    func testAnUnusableFixIsDropped() {
        XCTAssertNil(LocationFix.usable(latitude: -18.9, longitude: 47.5, accuracyMeters: -1),
                     "iOS marks an invalid fix with a negative accuracy")
        XCTAssertNil(LocationFix.usable(latitude: .nan, longitude: 47.5, accuracyMeters: 8))
        XCTAssertNil(LocationFix.usable(latitude: 95, longitude: 47.5, accuracyMeters: 8))
        XCTAssertNil(LocationFix.usable(latitude: -18.9, longitude: 47.5, accuracyMeters: 9000))
    }
}

final class JobSiteReminderPlanTests: XCTestCase {
    private func site(_ id: String, latitude: Double) -> JobSite {
        JobSite(id: id, name: "Site \(id)", latitude: latitude, longitude: 47.5, radiusMeters: 150)
    }

    func testWithNoTimerRunningArrivingRemindsToStart() {
        let plan = JobSiteReminderPlan.make(sites: [site("a", latitude: -18.9)], timerRunning: false, near: nil)

        XCTAssertEqual(plan.count, 1)
        XCTAssertTrue(plan[0].onArrival)
        XCTAssertEqual(plan[0].body, "Start your hi day timer if you're working.")
        XCTAssertEqual(plan[0].id, "job-site-arrive-a")
    }

    func testWithATimerRunningLeavingRemindsToStop() {
        let plan = JobSiteReminderPlan.make(sites: [site("a", latitude: -18.9)], timerRunning: true, near: nil)

        XCTAssertFalse(plan[0].onArrival)
        XCTAssertEqual(plan[0].body, "Your hi day timer is still running. Stop it if you've finished work.")
        XCTAssertEqual(plan[0].id, "job-site-leave-a")
    }

    func testOnlyTheNearestSitesAreWatched() {
        let sites = (0..<20).map { site("\($0)", latitude: Double($0)) }
        let here = LocationFix(latitude: 19, longitude: 47.5, accuracyMeters: 10)

        let plan = JobSiteReminderPlan.make(sites: sites, timerRunning: false, near: here)

        XCTAssertEqual(plan.count, JobSiteReminderPlan.maxSites)
        XCTAssertEqual(Set(plan.map(\.site.id)), Set((5..<20).map { "\($0)" }))
    }
}
