import ActivityKit
import Foundation

/// The Lock Screen and Dynamic Island timer. One Live Activity per run of
/// this phone's timer, started and ended by the app (`LiveActivities`).
struct TimerActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var label: String
        var colour: String?
        var runningSince: Date
        /// The instant today's total would read zero, so it counts by itself.
        var todayCountingFrom: Date?
    }

    var organisationName: String
}

extension TimerActivityAttributes.ContentState {
    init?(_ glance: TimerGlance, now: Date = .now) {
        guard glance.state == .running, let runningSince = glance.runningSince else { return nil }
        self.init(
            label: glance.label ?? "Tracking",
            colour: glance.colour,
            runningSince: runningSince,
            todayCountingFrom: glance.todayCountingFrom(at: now))
    }
}
