import XCTest
@testable import Hiday

final class TimerClockTests: XCTestCase {
    private let readAt = Date(timeIntervalSince1970: 1_000_000)

    func testRunningTimeGrowsFromWhenTheServerAnswered() {
        var clock = TimerClock()
        clock.completedSeconds = 3600
        clock.openSeconds = 600
        clock.readAt = readAt
        clock.isTicking = true

        XCTAssertEqual(clock.todaySeconds(at: readAt.addingTimeInterval(30)), 4230)
    }

    func testPausedTimeIsFrozen() {
        var clock = TimerClock()
        clock.openSeconds = 600
        clock.readAt = readAt
        clock.isTicking = false

        XCTAssertEqual(clock.todaySeconds(at: readAt.addingTimeInterval(3600)), 600)
    }

    func testOnlyTheRunningProjectGainsLiveTime() {
        var clock = TimerClock()
        clock.completedByProject = ["a": 100, "b": 200]
        clock.openSeconds = 50
        clock.readAt = readAt
        clock.isTicking = true
        clock.hasRunningEntry = true
        clock.runningProjectId = "a"
        let now = readAt.addingTimeInterval(10)

        XCTAssertEqual(clock.seconds(forProject: "a", at: now), 160)
        XCTAssertEqual(clock.seconds(forProject: "b", at: now), 200)
    }

    func testATimerOnAnotherDeviceAddsToTodayButToNoProjectHere() {
        var clock = TimerClock()
        clock.completedByProject = ["a": 100]
        clock.openSeconds = 50
        clock.readAt = readAt
        clock.isTicking = true
        clock.hasRunningEntry = false

        XCTAssertEqual(clock.todaySeconds(at: readAt), 50)
        XCTAssertEqual(clock.seconds(forProject: "a", at: readAt), 100)
    }

    func testAPhoneClockBehindTheAnswerNeverCountsBackwards() {
        var clock = TimerClock()
        clock.openSeconds = 600
        clock.readAt = readAt
        clock.isTicking = true

        XCTAssertEqual(clock.todaySeconds(at: readAt.addingTimeInterval(-5)), 600)
    }

    func testAStopMovesTheRunningTimeIntoItsProjectsTotal() {
        var clock = TimerClock()
        clock.completedByProject = ["a": 100]
        clock.projectStart(projectId: "a", at: readAt)

        clock.projectStop(at: readAt.addingTimeInterval(60))

        XCTAssertEqual(clock.completedByProject["a"], 160)
        XCTAssertEqual(clock.todaySeconds(at: readAt.addingTimeInterval(600)), 60)
        XCTAssertFalse(clock.hasRunningEntry)
    }

    func testANewDayStartsFromNothingAndCountsARunningTimerFromMidnight() {
        var clock = TimerClock()
        clock.completedSeconds = 30_000
        let midnight = readAt
        let startedYesterday = midnight.addingTimeInterval(-3600)

        clock.startNewDay(at: midnight, runningSince: startedYesterday)

        XCTAssertEqual(clock.todaySeconds(at: midnight.addingTimeInterval(120)), 120)
    }
}
