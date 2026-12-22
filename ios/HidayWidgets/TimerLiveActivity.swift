import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

/// The running timer on the Lock Screen and in the Dynamic Island, with a
/// Stop button. The clock counts by itself, so the app never has to update
/// it while it runs.
struct TimerLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: TimerActivityAttributes.self) { context in
            LockScreenTimer(state: context.state)
                .padding()
                .activityBackgroundTint(Brand.ink)
                .activitySystemActionForegroundColor(Brand.chalk)
        } dynamicIsland: { context in
            let state = context.state
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        ProjectDot(colour: state.colour)
                        Text(state.label).font(.brand(16, .bold, relativeTo: .headline)).lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(state.runningSince, style: .timer)
                        .font(.brandData(20, relativeTo: .title3))
                        .foregroundStyle(Brand.sun)
                        .monospacedDigit()
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 110, alignment: .trailing)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack {
                        TodayLine(state: state)
                        Spacer()
                        StopButton()
                    }
                }
            } compactLeading: {
                ProjectDot(colour: state.colour)
            } compactTrailing: {
                Text(timerInterval: state.runningSince...Date.distantFuture, countsDown: false)
                    .font(.brandData(14, relativeTo: .caption))
                    .foregroundStyle(Brand.sun)
                    .monospacedDigit()
                    .frame(maxWidth: 56)
            } minimal: {
                Image(systemName: "timer")
                    .foregroundStyle(ProjectColour.color(named: state.colour))
            }
            .keylineTint(Brand.sun)
        }
    }
}

private struct LockScreenTimer: View {
    let state: TimerActivityAttributes.ContentState

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    ProjectDot(colour: state.colour)
                    Text(state.label)
                        .font(.brand(15, .bold, relativeTo: .headline))
                        .foregroundStyle(Brand.chalk)
                        .lineLimit(1)
                }
                Text(state.runningSince, style: .timer)
                    .font(.brandData(32, relativeTo: .title))
                    .foregroundStyle(Brand.sun)
                    .monospacedDigit()
                TodayLine(state: state)
            }
            Spacer()
            StopButton()
        }
    }
}

private struct TodayLine: View {
    let state: TimerActivityAttributes.ContentState

    var body: some View {
        if let from = state.todayCountingFrom {
            HStack(spacing: 4) {
                Text("Today")
                Text(from, style: .timer).monospacedDigit()
            }
            .font(.brand(12, .semibold, relativeTo: .caption))
            .foregroundStyle(Brand.inkSoft)
        }
    }
}

private struct StopButton: View {
    var body: some View {
        Button(intent: StopTimerIntent()) {
            Label("Stop", systemImage: "stop.fill")
                .labelStyle(.iconOnly)
                .font(.system(size: 20, weight: .black))
                .foregroundStyle(Brand.ink)
                .frame(width: 52, height: 52)
                .background(Brand.volt, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Brand.chalk, lineWidth: 3))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Stop timer")
    }
}
