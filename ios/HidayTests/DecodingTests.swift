import XCTest
@testable import Hiday

/// The JSON here is what the backend sends today; a decoding change that
/// breaks it would break the app against every server already deployed.
final class DecodingTests: XCTestCase {
    func testCurrentTimerWithARunningEntry() throws {
        let json = """
        {
          "entry": {
            "id": "e1", "membershipId": "m1", "projectId": "p1", "taskId": null,
            "startedAt": "2026-12-02T08:00:00.000Z", "endedAt": null,
            "source": "mobile", "deviceId": "d1", "pausedAt": null, "pausedSeconds": 0
          },
          "elsewhere": null,
          "now": "2026-12-02T09:00:00.123Z",
          "workedSeconds": 3600
        }
        """
        let current = try APIClient.decoder.decode(CurrentTimer.self, from: Data(json.utf8))

        XCTAssertEqual(current.entry?.projectId, "p1")
        XCTAssertNil(current.entry?.pausedAt)
        XCTAssertEqual(current.workedSeconds, 3600)
        XCTAssertNil(current.limitReached)
    }

    func testAnEntryFromAnOlderServerWithoutPauseFields() throws {
        let json = """
        {"id": "e1", "projectId": null, "taskId": null, "startedAt": "2026-12-02T08:00:00Z", "endedAt": null}
        """
        let entry = try APIClient.decoder.decode(TimeEntry.self, from: Data(json.utf8))

        XCTAssertEqual(entry.pausedSeconds, 0)
        XCTAssertNil(entry.pausedAt)
    }

    func testErrorMessagesAsAStringOrAList() throws {
        let single = try APIClient.decoder.decode(ErrorBody.self, from: Data(#"{"message":"No"}"#.utf8))
        let list = try APIClient.decoder.decode(ErrorBody.self, from: Data(#"{"message":["First","Second"]}"#.utf8))

        XCTAssertEqual(single.message, "No")
        XCTAssertEqual(list.message, "First")
    }

    func testTotals() throws {
        let json = """
        {"workedSeconds": 120.5, "deviceSeconds": 60, "projects": [{"projectId": null, "seconds": 120.5}]}
        """
        let totals = try APIClient.decoder.decode(CompletedTotals.self, from: Data(json.utf8))

        XCTAssertEqual(totals.workedSeconds, 120.5)
        XCTAssertNil(totals.projects.first?.projectId)
    }
}
