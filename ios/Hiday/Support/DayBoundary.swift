import Foundation

/// The organisation's timezone decides when a day starts — the server's
/// midnight split, limits and totals all count from it — so "today" is
/// drawn there, not in the phone's own zone.
enum DayBoundary {
    static func startOfDay(containing instant: Date, in zone: TimeZone) -> Date {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        return calendar.startOfDay(for: instant)
    }
}
