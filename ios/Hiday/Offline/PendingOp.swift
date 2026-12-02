import Foundation

/// One timer action waiting to reach the server, in the order it happened.
/// A switch is recorded as a stop and a start at the same instant.
struct PendingOp: Codable, Equatable, Identifiable {
    enum Kind: String, Codable {
        case start
        case stop
    }

    let kind: Kind
    /// When it happened, on the server's clock as best the phone knows it.
    let at: Date
    /// Generated once, before the first attempt, and reused on every replay
    /// so the server recognises a repeat instead of acting twice.
    let opId: String
    /// Who took it — see `StoredSession.owner`. Only the owner's actions are
    /// ever sent, so they can't land on somebody else's timesheet.
    let owner: String
    var projectId: String?
    var taskId: String?
    /// Stop: the server's id for the entry it ends, once known. Neither this
    /// nor `localEntryId` means "whatever this device has running".
    var entryId: String?
    /// Start: the local id of the entry it stands for. Stop: the local entry
    /// it ends, until that entry's start lands and the server names it.
    var localEntryId: String?

    var id: String { opId }
}

/// Where the queue lives between launches.
protocol PendingOpStore: AnyObject {
    func read() -> [PendingOp]
    func write(_ ops: [PendingOp])
}

final class MemoryPendingOpStore: PendingOpStore {
    private var ops: [PendingOp] = []
    func read() -> [PendingOp] { ops }
    func write(_ ops: [PendingOp]) { self.ops = ops }
}

/// A JSON file in Application Support, written atomically: the queue is
/// somebody's hours, and a half-written file would lose all of them.
final class FilePendingOpStore: PendingOpStore {
    private let url: URL

    init(url: URL) {
        self.url = url
    }

    func read() -> [PendingOp] {
        guard let data = try? Data(contentsOf: url) else { return [] }
        return (try? JSONDecoder().decode([PendingOp].self, from: data)) ?? []
    }

    func write(_ ops: [PendingOp]) {
        if ops.isEmpty {
            try? FileManager.default.removeItem(at: url)
            return
        }
        guard let data = try? JSONEncoder().encode(ops) else { return }
        try? data.write(to: url, options: .atomic)
    }
}

enum AppFiles {
    /// `Application Support/hiday`, created on first use.
    static var directory: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let dir = base.appendingPathComponent("hiday", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    static var pendingTimerOps: URL { directory.appendingPathComponent("pending-timer-ops.json") }
    static var offlineSnapshot: URL { directory.appendingPathComponent("offline-snapshot.json") }
}
