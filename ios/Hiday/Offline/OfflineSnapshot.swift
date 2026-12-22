import Foundation

/// The last thing the server said about everything the screen shows, kept on
/// disk so the app opens with no signal (ADR-0025's offline cache, for the
/// phone). It holds only what was *received* — the queue holds what is
/// waiting to be sent — and is overwritten in place.
///
/// Keyed to the owner from the start: the desktop's cache, keyed to the
/// device, showed one person's projects to the next person on the machine.
struct OfflineSnapshot: Codable {
    var owner: String
    var savedAt: Date

    var projectsEnabled: Bool
    var projects: [Project]
    var allowedApps: String
    var timezone: String?
    var webAppURL: URL?
    var disclosureText: String?

    /// Today's figures, and which day they belong to.
    var dayStart: Date
    var clock: TimerClock
    var todayEntries: [TimesheetEntry]

    /// This phone's running entry, as the screen last showed it.
    var running: LocalEntry?
    var elsewhereRunning: Bool
    var lastHeardFromServer: Date?
    /// What Play picks back up — see `TimerModel.resume`.
    var lastProjectId: String?
    var lastTaskId: String?
    /// Optional so a snapshot saved before ADR-0042 still loads.
    var locationTracking: Bool?
    var jobSites: [JobSite]?
    /// Optional so a snapshot saved before "Delete account" still loads.
    var isAdmin: Bool?
}

protocol SnapshotStore: AnyObject {
    func load() -> OfflineSnapshot?
    func save(_ snapshot: OfflineSnapshot)
    func clear()
}

final class MemorySnapshotStore: SnapshotStore {
    private var snapshot: OfflineSnapshot?
    func load() -> OfflineSnapshot? { snapshot }
    func save(_ snapshot: OfflineSnapshot) { self.snapshot = snapshot }
    func clear() { snapshot = nil }
}

final class FileSnapshotStore: SnapshotStore {
    private let url: URL

    init(url: URL = AppFiles.offlineSnapshot) {
        self.url = url
    }

    func load() -> OfflineSnapshot? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(OfflineSnapshot.self, from: data)
    }

    func save(_ snapshot: OfflineSnapshot) {
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        try? data.write(to: url, options: .atomic)
    }

    func clear() {
        try? FileManager.default.removeItem(at: url)
    }
}
