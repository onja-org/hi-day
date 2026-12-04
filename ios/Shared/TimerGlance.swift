import Foundation

/// What the Lock Screen, the Dynamic Island and the home-screen widget show
/// about the timer: a small copy of the app's state, written by the app and
/// read by the widget extension, which has no network and no session.
///
/// Everything that moves is a date the system counts from by itself
/// (`Text(_:style: .timer)`), so nothing has to be rewritten every second
/// and the widget stays right while the app is suspended.
struct TimerGlance: Codable, Equatable {
    enum State: String, Codable {
        /// This phone's timer is running.
        case running
        /// A timer is running on the web or another device.
        case elsewhere
        case idle
    }

    var state: State
    /// The running Project's name, or "Tracking" when Projects are off.
    var label: String?
    var colour: String?
    /// When this phone's running entry started.
    var runningSince: Date?

    /// Today's worked time at `todayAsOf`, and whether it is still growing.
    var todaySeconds: Double
    var todayAsOf: Date
    var todayTicking: Bool
    /// When the organisation's day ends; today's total starts again then.
    var dayEndsAt: Date

    /// What a Start button would pick back up, or nil when a timer can't be
    /// started without opening the app (no Project tracked yet, or the
    /// organisation tracks time from the desktop only).
    var resumeLabel: String?
    var canResume: Bool

    /// Today's worked time at `now`, starting from zero once the day ends.
    func todaySeconds(at now: Date) -> Double {
        if now >= dayEndsAt {
            return todayTicking ? now.timeIntervalSince(dayEndsAt) : 0
        }
        guard todayTicking else { return todaySeconds }
        return todaySeconds + max(0, now.timeIntervalSince(todayAsOf))
    }

    /// The instant today's total would read zero, for a counting clock — or
    /// nil while it isn't counting. After the day ends it counts from then.
    func todayCountingFrom(at now: Date) -> Date? {
        guard todayTicking else { return nil }
        if now >= dayEndsAt { return dayEndsAt }
        return todayAsOf.addingTimeInterval(-todaySeconds)
    }

    /// Whether the widget and the Live Activity need redrawing. Each poll
    /// re-reads today's total a moment later and a little off, which on its
    /// own isn't worth one of iOS's limited widget reloads.
    func differsMeaningfully(from other: TimerGlance) -> Bool {
        var a = self
        var b = other
        let todayMoved: Bool
        if a.todayTicking && b.todayTicking {
            let from = a.todayCountingFrom(at: a.todayAsOf) ?? a.todayAsOf
            let otherFrom = b.todayCountingFrom(at: b.todayAsOf) ?? b.todayAsOf
            todayMoved = abs(from.timeIntervalSince(otherFrom)) >= Self.todayTolerance
        } else {
            todayMoved = a.todayTicking != b.todayTicking
                || abs(a.todaySeconds - b.todaySeconds) >= Self.todayTolerance
        }
        a.todaySeconds = 0; a.todayAsOf = .distantPast
        b.todaySeconds = 0; b.todayAsOf = .distantPast
        return todayMoved || a != b
    }

    /// How far today's total may drift before it is redrawn.
    static let todayTolerance: TimeInterval = 30
}
