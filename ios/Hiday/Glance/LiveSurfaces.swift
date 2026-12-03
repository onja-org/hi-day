import ActivityKit
import Foundation
import WidgetKit

/// The widget and the Lock Screen timer, kept in step with the app.
@MainActor
final class LiveSurfaces: TimerSurfacing {
    private let organisationName: String

    init(organisationName: String) {
        self.organisationName = organisationName
    }

    func show(_ glance: TimerGlance) {
        GlanceStore.shared.save(glance)
        WidgetCenter.shared.reloadAllTimelines()
        LiveActivities.sync(glance, organisationName: organisationName)
    }

    func clear() {
        Self.clearAll()
    }

    static func clearAll() {
        GlanceStore.shared.clear()
        WidgetCenter.shared.reloadAllTimelines()
        LiveActivities.sync(nil, organisationName: "")
    }
}

/// Starts, updates and ends the Lock Screen timer (`LiveActivityPlan`).
///
/// iOS only lets the app start one while it is on screen. A timer started
/// from the widget with the app closed gets its Live Activity the next time
/// hiday is opened.
@MainActor
enum LiveActivities {
    private static let startedRunKey = "live-activity-run-since"

    private static var startedRunSince: Date? {
        get { UserDefaults.standard.object(forKey: startedRunKey) as? Date }
        set { UserDefaults.standard.set(newValue, forKey: startedRunKey) }
    }

    private static var showing: [Activity<TimerActivityAttributes>] {
        Activity<TimerActivityAttributes>.activities.filter {
            $0.activityState == .active || $0.activityState == .stale
        }
    }

    static func sync(_ glance: TimerGlance?, organisationName: String) {
        let showing = showing
        let step = LiveActivityPlan.step(
            for: glance, hasActivity: !showing.isEmpty, startedRunSince: startedRunSince)
        switch step {
        case .nothing:
            break
        case .end:
            endAll()
            startedRunSince = nil
        case .update:
            guard let glance, let state = TimerActivityAttributes.ContentState(glance) else { return }
            startedRunSince = glance.runningSince
            for activity in showing {
                Task { await activity.update(ActivityContent(state: state, staleDate: nil)) }
            }
        case .replace:
            endAll()
            startedRunSince = nil
            start(glance, organisationName: organisationName)
        case .start:
            start(glance, organisationName: organisationName)
        }
    }

    private static func start(_ glance: TimerGlance?, organisationName: String) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled,
              let glance, let state = TimerActivityAttributes.ContentState(glance) else { return }
        do {
            _ = try Activity.request(
                attributes: TimerActivityAttributes(organisationName: organisationName),
                content: ActivityContent(state: state, staleDate: nil),
                pushType: nil)
            startedRunSince = glance.runningSince
        } catch {
            // Usually: the app isn't on screen. Not remembered, so the next
            // time it opens with this run still going, it's tried again.
        }
    }

    private static func endAll() {
        for activity in Activity<TimerActivityAttributes>.activities {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
    }
}
