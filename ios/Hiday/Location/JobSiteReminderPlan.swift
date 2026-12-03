import Foundation

/// One reminder the phone asks iOS to show at a job site's edge.
struct PlannedSiteReminder: Equatable {
    let id: String
    let site: JobSite
    /// Arriving (no timer running) or leaving (timer running).
    let onArrival: Bool
    let title: String
    let body: String
}

/// Which job site reminders to have in place (ADR-0042). Remind only —
/// nothing here starts or stops a timer.
///
/// With no timer running, arriving at a site says "start your timer?".
/// With one running, leaving a site says "your timer is still running".
/// Never both: the phone re-plans after every tap, so the right half is
/// always the one in place. iOS watches a limited number of places per
/// app, so only the nearest few are planned.
enum JobSiteReminderPlan {
    static let maxSites = 15

    static func make(sites: [JobSite], timerRunning: Bool, near: LocationFix?) -> [PlannedSiteReminder] {
        nearest(sites, to: near).map { site in
            timerRunning
                ? PlannedSiteReminder(
                    id: "job-site-leave-\(site.id)", site: site, onArrival: false,
                    title: "You left \(site.name)",
                    body: "Your hiday timer is still running. Stop it if you've finished work.")
                : PlannedSiteReminder(
                    id: "job-site-arrive-\(site.id)", site: site, onArrival: true,
                    title: "You're at \(site.name)",
                    body: "Start your hiday timer if you're working.")
        }
    }

    private static func nearest(_ sites: [JobSite], to fix: LocationFix?) -> [JobSite] {
        guard sites.count > maxSites else { return sites }
        guard let fix else { return Array(sites.prefix(maxSites)) }
        return Array(sites
            .sorted { distance(fix, $0) < distance(fix, $1) }
            .prefix(maxSites))
    }

    /// Equirectangular — plenty to rank sites by how near they are.
    private static func distance(_ fix: LocationFix, _ site: JobSite) -> Double {
        let x = (site.longitude - fix.longitude) * cos((site.latitude + fix.latitude) / 2 * .pi / 180)
        let y = site.latitude - fix.latitude
        return x * x + y * y
    }
}
