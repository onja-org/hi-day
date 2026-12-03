import Foundation

enum DurationFormat {
    /// `3:07:12` — the running clock.
    static func clock(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded(.down)))
        return String(format: "%d:%02d:%02d", total / 3600, (total % 3600) / 60, total % 60)
    }

    /// `2h 05m` — a project's or an entry's time today.
    static func short(_ seconds: Double) -> String {
        let minutes = max(0, Int(seconds.rounded(.down))) / 60
        return String(format: "%dh %02dm", minutes / 60, minutes % 60)
    }
}
