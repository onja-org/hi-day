import Foundation

/// Today's worked time, as the server last reported it plus what has run
/// since. Pure, so it can be tested without a network or a clock.
struct TimerClock: Equatable {
    /// Worked seconds today beyond the open entries (`/totals`).
    var completedSeconds: Double = 0
    /// Each Project's completed seconds today; `nil` key is "no Project".
    var completedByProject: [String?: Double] = [:]
    /// Worked seconds of the open entries at `readAt` (`/current`).
    var openSeconds: Double = 0
    /// When `openSeconds` was received, on the phone's own clock.
    var readAt: Date = .distantPast
    /// Whether the open time is still growing (running and not paused).
    var isTicking = false
    /// The Project the phone's own running entry is on, if any.
    var runningProjectId: String?
    var hasRunningEntry = false

    /// Open time right now: frozen while paused, growing while running.
    func openSeconds(at now: Date) -> Double {
        guard isTicking else { return openSeconds }
        return openSeconds + max(0, now.timeIntervalSince(readAt))
    }

    func todaySeconds(at now: Date) -> Double {
        completedSeconds + openSeconds(at: now)
    }

    func seconds(forProject projectId: String?, at now: Date) -> Double {
        let completed = completedByProject[projectId] ?? 0
        guard hasRunningEntry, runningProjectId == projectId else { return completed }
        return completed + openSeconds(at: now)
    }
}
