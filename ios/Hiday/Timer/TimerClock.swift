import Foundation

/// Today's worked time, as the server last reported it plus what has run
/// since. Pure, so it can be tested without a network or a clock.
struct TimerClock: Equatable, Codable {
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

    // MARK: Offline projections
    //
    // What a tap does to the clock before the server has heard of it. The
    // next answer from the server replaces all of this with the real figures.

    /// A timer started at `now`. Anything already running was stopped first.
    mutating func projectStart(projectId: String?, at now: Date) {
        openSeconds = 0
        readAt = now
        isTicking = true
        hasRunningEntry = true
        runningProjectId = projectId
    }

    /// The running timer stopped at `now`: its time moves into today's
    /// completed figures, for the day and for its Project.
    mutating func projectStop(at now: Date) {
        let open = openSeconds(at: now)
        completedSeconds += open
        if hasRunningEntry {
            completedByProject[runningProjectId, default: 0] += open
        }
        openSeconds = 0
        readAt = now
        isTicking = false
        hasRunningEntry = false
        runningProjectId = nil
    }

    /// A new day began while offline: nothing is completed yet, and a timer
    /// still running counts only from midnight (or its own start, if later).
    mutating func startNewDay(at dayStart: Date, runningSince startedAt: Date?) {
        completedSeconds = 0
        completedByProject = [:]
        openSeconds = 0
        if let startedAt {
            readAt = max(dayStart, startedAt)
            isTicking = true
        } else {
            readAt = dayStart
            isTicking = false
        }
    }

    func seconds(forProject projectId: String?, at now: Date) -> Double {
        let completed = completedByProject[projectId] ?? 0
        guard hasRunningEntry, runningProjectId == projectId else { return completed }
        return completed + openSeconds(at: now)
    }
}
