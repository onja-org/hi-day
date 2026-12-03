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
    /// Where the phone was when it was tapped (ADR-0042), when the
    /// organisation records that and a fix came in time.
    var location: LocationFix?
    /// Held back until a fix arrives or this passes — whichever is first —
    /// so a poll can't send the tap a moment before its location is known.
    /// Written to disk with it: if the app is killed while waiting, the
    /// deadline lapses and the tap goes without one.
    var awaitingLocationUntil: Date?

    var id: String { opId }
}

/// A start that reached the server, remembered after it leaves the queue.
/// The screen (or a snapshot saved a moment too early) can still hold the
/// entry's local id; a stop recorded against it then still finds the entry
/// instead of being taken for one whose start never landed.
struct LandedStart: Codable, Equatable {
    let localEntryId: String
    /// The server's id for it, or nil when it landed but the reply couldn't
    /// be read — its stops then end whatever this device runs.
    let entryId: String?
    let owner: String
    let landedAt: Date
}

/// Everything the queue keeps on disk, written in one piece.
struct QueueFile: Codable, Equatable {
    var ops: [PendingOp] = []
    var landed: [LandedStart] = []
}

/// Where the queue lives between launches.
protocol PendingOpStore: AnyObject {
    func load() -> QueueFile
    func save(_ file: QueueFile)
}

extension PendingOpStore {
    func read() -> [PendingOp] { load().ops }

    func write(_ ops: [PendingOp]) {
        var file = load()
        file.ops = ops
        save(file)
    }
}

final class MemoryPendingOpStore: PendingOpStore {
    private var file = QueueFile()
    func load() -> QueueFile { file }
    func save(_ file: QueueFile) { self.file = file }
}

/// A JSON file in Application Support, written atomically: the queue is
/// somebody's hours, and a half-written file would lose all of them.
final class FilePendingOpStore: PendingOpStore {
    private let url: URL

    init(url: URL) {
        self.url = url
    }

    func load() -> QueueFile {
        guard let data = try? Data(contentsOf: url) else { return QueueFile() }
        return (try? JSONDecoder().decode(QueueFile.self, from: data)) ?? QueueFile()
    }

    func save(_ file: QueueFile) {
        if file.ops.isEmpty && file.landed.isEmpty {
            try? FileManager.default.removeItem(at: url)
            return
        }
        guard let data = try? JSONEncoder().encode(file) else { return }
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
