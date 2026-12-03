import Foundation

/// The entry this phone believes it has running: the server's, or one
/// started offline that the server hasn't named yet (`offline-…`).
struct LocalEntry: Codable, Equatable {
    var id: String
    var projectId: String?
    var taskId: String?
    var startedAt: Date

    static let localPrefix = "offline-"

    var isLocal: Bool { id.hasPrefix(Self.localPrefix) }

    static func newLocal(projectId: String?, taskId: String?, startedAt: Date) -> LocalEntry {
        LocalEntry(
            id: localPrefix + UUID().uuidString.lowercased(),
            projectId: projectId, taskId: taskId, startedAt: startedAt)
    }

    init(id: String, projectId: String?, taskId: String?, startedAt: Date) {
        self.id = id
        self.projectId = projectId
        self.taskId = taskId
        self.startedAt = startedAt
    }

    init(_ entry: TimeEntry) {
        self.init(id: entry.id, projectId: entry.projectId, taskId: entry.taskId, startedAt: entry.startedAt)
    }
}
