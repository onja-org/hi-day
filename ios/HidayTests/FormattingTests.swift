import XCTest
@testable import Hiday

final class FormattingTests: XCTestCase {
    func testClock() {
        XCTAssertEqual(DurationFormat.clock(0), "0:00:00")
        XCTAssertEqual(DurationFormat.clock(11_232.9), "3:07:12")
        XCTAssertEqual(DurationFormat.clock(-4), "0:00:00")
    }

    func testShort() {
        XCTAssertEqual(DurationFormat.short(7_500), "2h 05m")
        XCTAssertEqual(DurationFormat.short(59), "0h 00m")
    }

    func testTodayStartsAtTheOrganisationsMidnight() {
        // 02:00 UTC is still the previous evening in Los Angeles.
        let instant = ISO8601.parse("2026-12-02T02:00:00.000Z")!
        let zone = TimeZone(identifier: "America/Los_Angeles")!

        XCTAssertEqual(
            DayBoundary.startOfDay(containing: instant, in: zone),
            ISO8601.parse("2026-12-01T08:00:00.000Z"))
    }

    func testServerAddresses() {
        XCTAssertEqual(ServerAddress.parse(" https://api.hiday.io/ ")?.absoluteString, "https://api.hiday.io")
        XCTAssertNotNil(ServerAddress.parse("http://localhost:3001"))
        XCTAssertNotNil(ServerAddress.parse("http://192.168.1.20:3001"))
        XCTAssertNil(ServerAddress.parse("http://api.example.com"))
        XCTAssertNil(ServerAddress.parse("not a url"))
    }
}
