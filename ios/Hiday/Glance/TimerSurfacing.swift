import Foundation

/// Where the timer shows outside the app: the home-screen widget, the Lock
/// Screen and the Dynamic Island. `LiveSurfaces` is the real one; tests use
/// a fake.
@MainActor
protocol TimerSurfacing: AnyObject {
    func show(_ glance: TimerGlance)
    /// Signed out: nothing about this person stays on the Lock Screen.
    func clear()
}

enum LiveActivityStep: Equatable {
    case nothing
    case start
    case update
    /// A different run is showing: end it, then start this one.
    case replace
    /// The timer stopped: end what's showing and forget the run.
    case end
}

/// When to start, update or end the Lock Screen timer. Pure, so the rules
/// are tested without ActivityKit.
enum LiveActivityPlan {
    /// How close two start times must be to be the same run. An entry
    /// started offline keeps its activity when the server names it with its
    /// own, slightly different, start.
    static let sameRunTolerance: TimeInterval = 10

    /// - Parameters:
    ///   - hasActivity: one is on the Lock Screen now.
    ///   - startedRunSince: the start of the run the app last showed one for.
    static func step(for glance: TimerGlance?, hasActivity: Bool, startedRunSince: Date?) -> LiveActivityStep {
        guard let glance, glance.state == .running, let since = glance.runningSince else {
            return hasActivity || startedRunSince != nil ? .end : .nothing
        }
        let sameRun = startedRunSince.map { abs($0.timeIntervalSince(since)) < sameRunTolerance } ?? false
        if hasActivity {
            return sameRun ? .update : .replace
        }
        // Nothing showing for a run that already had one: the person swiped
        // it away, or iOS ended it after its eight hours. Either way it
        // isn't put back; the next run gets a new one.
        return sameRun ? .nothing : .start
    }
}
