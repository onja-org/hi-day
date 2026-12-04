import CoreLocation
import Foundation
import UserNotifications

/// Puts the job site reminders from `JobSiteReminderPlan` in place.
///
/// They are location-triggered notifications that iOS itself delivers on
/// crossing a site's edge, even with hiday closed — which needs only "While
/// Using the App" location, and no location tracking by the app at all.
/// Remind only: tapping one opens hiday, nothing more (ADR-0042).
@MainActor
enum JobSiteReminders {
    private static let prefix = "job-site-"
    /// Changes run one after another, so a quick cancel can't be undone by
    /// an earlier replace finishing late.
    private static var chain: Task<Void, Never>?

    static func replace(with plan: [PlannedSiteReminder]) {
        enqueue { await apply(plan) }
    }

    static func cancelAll() {
        enqueue { await apply([]) }
    }

    private static func enqueue(_ work: @escaping @MainActor () async -> Void) {
        let previous = chain
        chain = Task { @MainActor in
            await previous?.value
            await work()
        }
    }

    private static func apply(_ plan: [PlannedSiteReminder]) async {
        let center = UNUserNotificationCenter.current()
        let stale = await center.pendingNotificationRequests()
            .map(\.identifier)
            .filter { $0.hasPrefix(prefix) }
        center.removePendingNotificationRequests(withIdentifiers: stale)

        for reminder in plan {
            let region = CLCircularRegion(
                center: CLLocationCoordinate2D(
                    latitude: reminder.site.latitude, longitude: reminder.site.longitude),
                radius: reminder.site.radiusMeters,
                identifier: reminder.id)
            region.notifyOnEntry = reminder.onArrival
            region.notifyOnExit = !reminder.onArrival

            let content = UNMutableNotificationContent()
            content.title = reminder.title
            content.body = reminder.body
            content.sound = .default

            let request = UNNotificationRequest(
                identifier: reminder.id,
                content: content,
                trigger: UNLocationNotificationTrigger(region: region, repeats: true))
            try? await center.add(request)
        }
    }
}
