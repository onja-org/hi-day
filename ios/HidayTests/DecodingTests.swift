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

    /// Every field `TimeEntriesService` puts on a list item today, including
    /// the ones the app ignores, for a finished entry and a running one.
    func testTodaysTimesheetEntries() throws {
        let json = """
        [
          {
            "id": "e1", "membershipId": "m1", "projectId": "p1", "taskId": "t1",
            "startedAt": "2026-12-02T08:00:00.000Z", "endedAt": "2026-12-02T09:30:00.000Z",
            "source": "mobile", "deviceId": "d1", "pausedAt": null, "pausedSeconds": 600,
            "projectName": "Website", "projectColour": "teal", "taskName": "Homepage",
            "memberName": null, "memberEmail": "someone@acme.test", "type": "normal",
            "activePercentage": null, "activityCoveredSeconds": null, "activityMeasurableSeconds": null,
            "inputCounts": {"keystrokes": 1, "mouseClicks": 2, "mouseMovement": 3},
            "activityRecorded": false, "idleSeconds": null, "durationSeconds": 4800,
            "canEdit": true, "canDelete": true,
            "pauses": [{"pausedAt": "2026-12-02T08:30:00.000Z", "resumedAt": "2026-12-02T08:40:00.000Z"}]
          },
          {
            "id": "e2", "membershipId": "m1", "projectId": null, "taskId": null,
            "startedAt": "2026-12-02T10:00:00.000Z", "endedAt": null,
            "source": "web", "deviceId": null, "pausedAt": null, "pausedSeconds": 0,
            "projectName": null, "projectColour": null, "taskName": null,
            "memberName": "Someone", "memberEmail": "someone@acme.test", "type": "normal",
            "activePercentage": 42.5, "activityCoveredSeconds": 600, "activityMeasurableSeconds": 1200,
            "inputCounts": null, "activityRecorded": true, "idleSeconds": null, "durationSeconds": null,
            "canEdit": true, "canDelete": true, "pauses": []
          }
        ]
        """
        let entries = try APIClient.decoder.decode([TimesheetEntry].self, from: Data(json.utf8))

        XCTAssertEqual(entries.count, 2)
        XCTAssertEqual(entries[0].projectName, "Website")
        XCTAssertEqual(entries[0].durationSeconds, 4800)
        XCTAssertNil(entries[1].durationSeconds)
        XCTAssertNil(entries[1].endedAt)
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
