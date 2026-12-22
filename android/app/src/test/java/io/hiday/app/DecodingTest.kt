package io.hiday.app

import io.hiday.app.net.CompletedTotals
import io.hiday.app.net.CurrentTimer
import io.hiday.app.net.ErrorBody
import io.hiday.app.net.HidayJson
import io.hiday.app.net.TimeEntry
import io.hiday.app.net.TimesheetEntry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/// The JSON here is what the backend sends today; a decoding change that
/// breaks it would break the app against every server already deployed.
class DecodingTest {
    @Test
    fun currentTimerWithARunningEntry() {
        val json = """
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
        val current = HidayJson.decodeFromString<CurrentTimer>(json)

        assertEquals("p1", current.entry?.projectId)
        assertNull(current.entry?.pausedAt)
        assertEquals(3600.0, current.workedSeconds!!, 0.0)
        assertNull(current.limitReached)
    }

    @Test
    fun anEntryFromAnOlderServerWithoutPauseFields() {
        val json = """{"id": "e1", "projectId": null, "taskId": null, "startedAt": "2026-12-02T08:00:00Z", "endedAt": null}"""
        val entry = HidayJson.decodeFromString<TimeEntry>(json)

        assertEquals(0.0, entry.pausedSeconds, 0.0)
        assertNull(entry.pausedAt)
    }

    @Test
    fun aNullWhereTheAppExpectsANumberReadsAsItsDefault() {
        val json = """{"id": "e1", "startedAt": "2026-12-02T08:00:00+02:00", "pausedSeconds": null}"""
        val entry = HidayJson.decodeFromString<TimeEntry>(json)

        assertEquals(0.0, entry.pausedSeconds, 0.0)
        assertEquals("2026-12-02T06:00:00Z", entry.startedAt.toString())
    }

    /// Every field `TimeEntriesService` puts on a list item today, including
    /// the ones the app ignores, for a finished entry and a running one.
    @Test
    fun todaysTimesheetEntries() {
        val json = """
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
        val entries = HidayJson.decodeFromString<List<TimesheetEntry>>(json)

        assertEquals(2, entries.size)
        assertEquals("Website", entries[0].projectName)
        assertEquals(4800.0, entries[0].durationSeconds!!, 0.0)
        assertNull(entries[1].durationSeconds)
        assertNull(entries[1].endedAt)
    }

    @Test
    fun errorMessagesAsAStringOrAList() {
        assertEquals("No", ErrorBody.message("""{"message":"No"}"""))
        assertEquals("First", ErrorBody.message("""{"message":["First","Second"]}"""))
        assertNull(ErrorBody.message("<html>Bad gateway</html>"))
    }

    @Test
    fun totals() {
        val json = """{"workedSeconds": 120.5, "deviceSeconds": 60, "projects": [{"projectId": null, "seconds": 120.5}]}"""
        val totals = HidayJson.decodeFromString<CompletedTotals>(json)

        assertEquals(120.5, totals.workedSeconds, 0.0)
        assertNull(totals.projects.first().projectId)
    }
}
