import SwiftUI
import WidgetKit

/// The widget extension: the home-screen and Lock Screen timer widget, and
/// the Live Activity on the Lock Screen and in the Dynamic Island. It reads
/// only the `TimerGlance` the app leaves in the App Group, and its buttons
/// run in the app (`TimerIntents.swift`).
@main
struct HidayWidgetsBundle: WidgetBundle {
    var body: some Widget {
        TimerWidget()
        TimerLiveActivity()
    }
}

/// Today's total: counting while time is being tracked, still otherwise.
struct TodayTotal: View {
    let glance: TimerGlance
    let date: Date

    var body: some View {
        if let from = glance.todayCountingFrom(at: date) {
            Text(from, style: .timer)
        } else {
            Text(DurationFormat.clock(glance.todaySeconds(at: date)))
        }
    }
}

struct ProjectDot: View {
    let colour: String?
    var size: CGFloat = 10

    var body: some View {
        Circle()
            .fill(ProjectColour.color(named: colour))
            .frame(width: size, height: size)
    }
}
