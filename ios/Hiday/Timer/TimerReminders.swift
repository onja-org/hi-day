import Foundation
import UserNotifications

/// "Still working?" notifications while a timer runs.
///
/// A phone's timer is never closed by the server for going quiet (ADR-0039)
/// — iOS suspends the app as soon as it leaves the screen — so a forgotten
/// timer keeps counting. These are scheduled on the phone itself when the
/// timer starts, so they arrive even with no connection, and are withdrawn
/// when it stops or pauses.
enum TimerReminders {
    private static let prefix = "running-timer-"
    /// Every two hours of running, up to twelve.
    static let reminderHours = [2, 4, 6, 8, 10, 12]

    static func requestPermission() async {
        _ = try? await UNUserNotificationCenter.current()
            .requestAuthorization(options: [.alert, .sound, .badge])
    }

    /// Replaces any reminders with ones for an entry running since `startedAt`.
    static func schedule(startedAt: Date, label: String, now: Date = .now) {
        let center = UNUserNotificationCenter.current()
        cancelAll()
        for hours in reminderHours {
            let fireAt = startedAt.addingTimeInterval(TimeInterval(hours * 3600))
            let delay = fireAt.timeIntervalSince(now)
            guard delay > 1 else { continue }

            let content = UNMutableNotificationContent()
            content.title = "Your timer is still running"
            content.body = "\(label) has been running for \(hours) hours. Still working? Open hi day to stop it."
            content.sound = .default

            let trigger = UNTimeIntervalNotificationTrigger(timeInterval: delay, repeats: false)
            let request = UNNotificationRequest(
                identifier: identifier(hours), content: content, trigger: trigger)
            center.add(request, withCompletionHandler: nil)
        }
    }

    /// Fixed identifiers, so scheduling again replaces rather than adds.
    private static func identifier(_ hours: Int) -> String {
        "\(prefix)\(hours)h"
    }

    static func cancelAll() {
        UNUserNotificationCenter.current()
            .removePendingNotificationRequests(withIdentifiers: reminderHours.map(identifier))
    }
}
