import Foundation

// Wire shapes for the `/device/*` routes — the same contract the desktop
// app uses (desktop/src/main/api-client.ts). Fields a newer server may add
// are ignored; fields an older one may omit are optional.

struct Project: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    let colour: String?
    let taskCount: Int?
}

struct ProjectTask: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
    let status: String
}

struct TasksResponse: Decodable {
    let tasks: [ProjectTask]
}

struct ProjectsSetting: Decodable {
    let projectsEnabled: Bool
}

struct TimeEntry: Decodable, Equatable {
    let id: String
    let projectId: String?
    let taskId: String?
    let startedAt: Date
    let endedAt: Date?
    let deviceId: String?
    /// Non-nil while the entry is paused — the instant the pause began.
    let pausedAt: Date?
    /// Seconds paused so far across every *closed* pause.
    let pausedSeconds: Double

    enum CodingKeys: String, CodingKey {
        case id, projectId, taskId, startedAt, endedAt, deviceId, pausedAt, pausedSeconds
    }

    init(
        id: String, projectId: String?, taskId: String?, startedAt: Date,
        endedAt: Date? = nil, deviceId: String? = nil, pausedAt: Date? = nil, pausedSeconds: Double = 0
    ) {
        self.id = id
        self.projectId = projectId
        self.taskId = taskId
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.deviceId = deviceId
        self.pausedAt = pausedAt
        self.pausedSeconds = pausedSeconds
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        projectId = try c.decodeIfPresent(String.self, forKey: .projectId)
        taskId = try c.decodeIfPresent(String.self, forKey: .taskId)
        startedAt = try c.decode(Date.self, forKey: .startedAt)
        endedAt = try c.decodeIfPresent(Date.self, forKey: .endedAt)
        deviceId = try c.decodeIfPresent(String.self, forKey: .deviceId)
        pausedAt = try c.decodeIfPresent(Date.self, forKey: .pausedAt)
        pausedSeconds = try c.decodeIfPresent(Double.self, forKey: .pausedSeconds) ?? 0
    }
}

struct LimitReached: Decodable, Equatable {
    let kind: String
    let limitHours: Double
}

/// `GET /device/time-entries/current`.
struct CurrentTimer: Decodable {
    /// This phone's own running entry — what its buttons act on.
    let entry: TimeEntry?
    /// A running entry on another device or the web, shown but not controlled.
    let elsewhere: TimeEntry?
    /// The server's clock at the read, so a skewed phone clock can't drift.
    let now: Date
    /// Worked seconds across every open entry, shared time counted once (ADR-0022).
    let workedSeconds: Double?
    let limitReached: LimitReached?
}

/// `GET /device/time-entries/totals` — time worked in the window beyond what
/// the open entries cover; the live clock adds those.
struct CompletedTotals: Decodable {
    struct ProjectSeconds: Decodable {
        let projectId: String?
        let seconds: Double
    }

    let workedSeconds: Double
    let projects: [ProjectSeconds]
}

/// One row of `GET /device/time-entries` — today's timesheet.
struct TimesheetEntry: Codable, Identifiable {
    let id: String
    let projectId: String?
    let projectName: String?
    let projectColour: String?
    let taskName: String?
    let startedAt: Date
    let endedAt: Date?
    let durationSeconds: Double?
    let source: String?
}

struct IdlePolicy: Decodable {
    let timezone: String?
}

struct ReminderSettings: Decodable {
    let intervalMinutes: Int
    let workingHoursPerDay: Double?
}

/// `GET /device/capture-settings` — only the parts a phone uses.
struct CaptureSettings: Decodable {
    struct Consent: Decodable {
        let required: Bool
    }

    /// `all`, `desktop_only` or `mobile_only`, with this member's override applied.
    let allowedApps: String?
    let consent: Consent?
    let reminders: ReminderSettings?
    let webAppUrl: String?
    /// Whether this person is an admin of the organisation, read fresh by the
    /// server each time. Admins get "Delete account" in the menu. Missing on
    /// a server that predates it, which reads as no.
    let isAdmin: Bool?
    /// Whether to send where the phone was with each start and stop
    /// (ADR-0042). Missing on a server that predates it, which reads as off
    /// — such a server would refuse the extra field.
    let locationTracking: Bool?
}

/// `GET /device/disclosure` — the organisation's monitoring notice, if any.
struct Disclosure: Decodable {
    let required: Bool
    let text: String?
}

struct PairingStarted: Decodable {
    let code: String
    let approvalUrl: String
}

struct PairingStatus: Decodable {
    let status: String
    let deviceId: String?
    let deviceToken: String?
    let userId: String?
    let organisationId: String?
    let email: String?
    let name: String?
    let organisationName: String?
}

/// The error body Nest returns: `message` is a string or a list of them.
struct ErrorBody: Decodable {
    let message: String?

    enum CodingKeys: String, CodingKey { case message }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let single = try? c.decode(String.self, forKey: .message) {
            message = single
        } else if let list = try? c.decode([String].self, forKey: .message) {
            message = list.first
        } else {
            message = nil
        }
    }
}

/// For requests whose response body the app doesn't read.
struct Empty: Decodable {}
