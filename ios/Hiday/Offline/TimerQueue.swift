import Foundation

/// What the queue sends. `APIClient` in the app; a fake in tests.
protocol TimerTransport {
    func start(
        projectId: String?, taskId: String?, startedAt: Date?, opId: String, location: LocationFix?
    ) async throws -> TimeEntry
    func stop(entryId: String?, endedAt: Date?, opId: String, location: LocationFix?) async throws -> TimeEntry
}

extension APIClient: TimerTransport {}

/// An action the server refused for good: the Project was archived while
/// the phone was away, a work-time limit was reached, a start reached back
/// too far. The time is lost either way; this is so the person is told.
struct RefusedOp: Equatable {
    let op: PendingOp
    let message: String
}

struct FlushResult: Equatable {
    /// Nothing of this owner's is left waiting.
    var settled = false
    var refused: [RefusedOp] = []
    /// The session was refused mid-replay. The queue is kept — these are the
    /// person's hours, and logging in again brings them back.
    var signedOut = false
    /// Entries started offline that the server has now named, by local id.
    var named: [String: TimeEntry] = [:]
    /// The server answered at least once.
    var reachedServer = false
    /// The last send never reached the server.
    var unreachable = false
}

/// Start and stop that work with no signal: the phone's port of the
/// desktop's `PendingTimerOps` (ADR-0025).
///
/// Every tap is written here **before** anything is sent, then the queue is
/// replayed in order. iOS can kill a backgrounded app without warning, so
/// asking first and queueing only on failure could lose a stop tapped just
/// before the phone was locked. A replay carries the time the button was
/// pressed, so hours land when they were worked, not when the signal came
/// back. A tap sent within a few seconds goes without a timestamp, and the
/// server's own clock decides, exactly as when online.
///
/// An action leaves the queue only on a verdict (`ServerVerdict`): accepted,
/// or refused in terms the server would repeat. A deploy, a 503 or a dead
/// connection keeps it in place.
@MainActor
final class TimerQueue {
    private let store: PendingOpStore
    private let owner: String
    private let now: () -> Date

    private var attempts = 0
    private var nextAttemptAt: Date = .distantPast
    private var inFlight: Task<FlushResult, Never>?

    /// A tap younger than this is sent as "now"; older ones carry their time.
    static let freshWindow: TimeInterval = 15
    /// How long a landed start's name is kept: the server accepts nothing
    /// reaching back further (`MAX_DEVICE_BACKDATE_MS`).
    static let landedMemory: TimeInterval = 30 * 24 * 60 * 60

    init(store: PendingOpStore, owner: String, now: @escaping () -> Date = Date.init) {
        self.store = store
        self.owner = owner
        self.now = now
    }

    // MARK: Reading

    /// This owner's actions, oldest first. Read from the store every time,
    /// never held across an `await`, so an action recorded mid-flush is
    /// never written over.
    var pending: [PendingOp] {
        store.read().filter { $0.owner == owner }
    }

    var hasPending: Bool { !pending.isEmpty }

    /// Whether a replay may be attempted now — false only while backing off
    /// a server that answered "not now".
    var isDue: Bool { now() >= nextAttemptAt }

    /// Drops everybody else's actions — at sign-in, so a previous person's
    /// queued hours can never be sent under this person's token.
    func discardOtherOwners() {
        var file = store.load()
        let before = file
        file.ops.removeAll { $0.owner != owner }
        file.landed.removeAll { $0.owner != owner }
        if file != before { store.save(file) }
    }

    /// The entry under the server's id, if it was started offline and that
    /// start has since landed; otherwise unchanged.
    func resolve(_ entry: LocalEntry) -> LocalEntry {
        guard entry.isLocal, let landed = landed(entry.id), let id = landed.entryId else { return entry }
        return LocalEntry(id: id, projectId: entry.projectId, taskId: entry.taskId, startedAt: entry.startedAt)
    }

    private func landed(_ localId: String) -> LandedStart? {
        store.load().landed.first { $0.owner == owner && $0.localEntryId == localId }
    }

    // MARK: Recording

    /// Records a start and returns the local entry standing for it. With
    /// `awaitingLocationFor`, it isn't sent until `settleLocation` or that
    /// many seconds, whichever is first.
    func recordStart(
        projectId: String?, taskId: String?, at: Date, awaitingLocationFor hold: TimeInterval? = nil
    ) -> LocalEntry {
        let entry = LocalEntry.newLocal(projectId: projectId, taskId: taskId, startedAt: at)
        append(PendingOp(
            kind: .start, at: at, opId: Self.newId(), owner: owner,
            projectId: projectId, taskId: taskId, entryId: nil, localEntryId: entry.id,
            awaitingLocationUntil: hold.map { now().addingTimeInterval($0) }))
        return entry
    }

    /// Records a stop of `entry` — by the server's id when it has one, or by
    /// the local id its queued start carries.
    func recordStop(of entry: LocalEntry, at: Date, awaitingLocationFor hold: TimeInterval? = nil) {
        var op = PendingOp(
            kind: .stop, at: at, opId: Self.newId(), owner: owner,
            projectId: nil, taskId: nil,
            entryId: entry.isLocal ? nil : entry.id,
            localEntryId: entry.isLocal ? entry.id : nil,
            awaitingLocationUntil: hold.map { now().addingTimeInterval($0) })
        if entry.isLocal, let landed = landed(entry.id) {
            op.entryId = landed.entryId
            op.localEntryId = nil
        }
        append(op)
    }

    /// Gives the taps made at `at` their location — or none, if no fix
    /// came — and lets them go.
    func settleLocation(_ fix: LocationFix?, forTapAt at: Date) {
        store.write(store.read().map { op in
            guard op.owner == owner, op.at == at, op.awaitingLocationUntil != nil else { return op }
            var settled = op
            settled.location = fix
            settled.awaitingLocationUntil = nil
            return settled
        })
    }

    private func append(_ op: PendingOp) {
        store.write(store.read() + [op])
    }

    // MARK: Replaying

    /// Sends waiting actions in order. One flush at a time: a caller that
    /// arrives while one is running waits for it rather than sending the
    /// same actions alongside it.
    func flush(using transport: TimerTransport) async -> FlushResult {
        if let inFlight { return await inFlight.value }
        let task = Task { await self.flushOnce(using: transport) }
        inFlight = task
        let result = await task.value
        inFlight = nil
        return result
    }

    private func flushOnce(using transport: TimerTransport) async -> FlushResult {
        var result = FlushResult()
        guard hasPending else {
            result.settled = true
            return result
        }
        guard isDue else { return result }

        while let op = pending.first {
            // A stop of an entry whose start is no longer queued. If that
            // start landed, point the stop at it; if not, it never reached
            // the server, so there is nothing to end — and sent bare it
            // would end something else.
            if op.kind == .stop, op.entryId == nil, let local = op.localEntryId,
               !pending.contains(where: { $0.kind == .start && $0.localEntryId == local }) {
                if let landed = landed(local) {
                    name(local, as: landed.entryId)
                } else {
                    remove([op.opId])
                }
                continue
            }

            // Its location is still coming. Everything after it waits too,
            // so the server sees taps in the order they were made.
            if let until = op.awaitingLocationUntil, now() < until {
                return result
            }

            let stale = now().timeIntervalSince(op.at) > Self.freshWindow
            var landed: TimeEntry?
            let verdict: ServerVerdict
            do {
                switch op.kind {
                case .start:
                    landed = try await transport.start(
                        projectId: op.projectId, taskId: op.taskId,
                        startedAt: stale ? op.at : nil, opId: op.opId, location: op.location)
                case .stop:
                    landed = try await transport.stop(
                        entryId: op.entryId, endedAt: stale ? op.at : nil, opId: op.opId,
                        location: op.location)
                }
                verdict = .accepted
            } catch {
                verdict = ServerVerdict.of(error)
            }

            switch verdict {
            case .signedOut:
                result.signedOut = true
                result.reachedServer = true
                return result

            case .undecided(let backOff):
                if backOff {
                    self.backOff()
                    result.reachedServer = true
                } else {
                    result.unreachable = true
                }
                return result

            case .accepted:
                result.reachedServer = true
                progressed()
                if op.kind == .start, let local = op.localEntryId {
                    // With an unreadable reply its id is unknown, so its
                    // stops end whatever this device runs.
                    remember(local, as: landed?.id)
                    name(local, as: landed?.id)
                    if let landed { result.named[local] = landed }
                }
                remove([op.opId])

            case .rejected(let message):
                result.reachedServer = true
                progressed()
                result.refused.append(RefusedOp(op: op, message: message))
                var settled = [op.opId]
                if op.kind == .start, let local = op.localEntryId {
                    // It made no entry, so its stops have nothing to end —
                    // and sent bare they'd end some other one.
                    settled += pending
                        .filter { $0.kind == .stop && $0.localEntryId == local }
                        .map(\.opId)
                }
                remove(settled)
            }
        }

        result.settled = true
        return result
    }

    /// Points the stops of an offline-started entry at the server's id for
    /// it — or, when that id is unknown, at whatever this device runs.
    private func name(_ localId: String, as entryId: String?) {
        store.write(store.read().map { op in
            guard op.kind == .stop, op.localEntryId == localId else { return op }
            var named = op
            named.entryId = entryId
            named.localEntryId = nil
            return named
        })
    }

    private func remember(_ localId: String, as entryId: String?) {
        var file = store.load()
        let cutoff = now().addingTimeInterval(-Self.landedMemory)
        file.landed.removeAll { $0.landedAt < cutoff || $0.localEntryId == localId }
        file.landed.append(LandedStart(
            localEntryId: localId, entryId: entryId, owner: owner, landedAt: now()))
        store.save(file)
    }

    /// Takes these actions out of the queue as it stands now.
    private func remove(_ opIds: [String]) {
        store.write(store.read().filter { !opIds.contains($0.opId) })
    }

    // MARK: Backing off

    private func backOff() {
        attempts += 1
        nextAttemptAt = now().addingTimeInterval(Self.retryDelay(attempts: attempts))
    }

    private func progressed() {
        attempts = 0
        nextAttemptAt = .distantPast
    }

    /// 5s, 10s, 20s … capped at five minutes.
    static func retryDelay(attempts: Int) -> TimeInterval {
        min(300, 5 * pow(2, Double(max(0, attempts - 1))))
    }

    private static func newId() -> String {
        UUID().uuidString.lowercased()
    }
}
