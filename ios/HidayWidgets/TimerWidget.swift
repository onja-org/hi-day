import AppIntents
import SwiftUI
import WidgetKit

struct GlanceEntry: TimelineEntry {
    let date: Date
    /// Nil when nobody is signed in on this phone.
    let glance: TimerGlance?
}

/// One entry now and one when the organisation's day ends, so yesterday's
/// total never shows in the morning. Otherwise the app asks for a reload
/// whenever what the widget shows changes.
struct GlanceProvider: TimelineProvider {
    func placeholder(in context: Context) -> GlanceEntry {
        GlanceEntry(date: .now, glance: .sample)
    }

    func getSnapshot(in context: Context, completion: @escaping (GlanceEntry) -> Void) {
        let glance = GlanceStore.shared.load()
        completion(GlanceEntry(date: .now, glance: glance ?? (context.isPreview ? .sample : nil)))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<GlanceEntry>) -> Void) {
        let now = Date.now
        let glance = GlanceStore.shared.load()
        var entries = [GlanceEntry(date: now, glance: glance)]
        if let dayEnd = glance?.dayEndsAt, dayEnd > now {
            entries.append(GlanceEntry(date: dayEnd, glance: glance))
        }
        completion(Timeline(entries: entries, policy: .never))
    }
}

struct TimerWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "TimerWidget", provider: GlanceProvider()) { entry in
            TimerWidgetView(entry: entry)
                // Home screen: the app's ink timer card. Lock Screen
                // families are tinted by iOS and ignore this.
                .containerBackground(Brand.ink, for: .widget)
        }
        .configurationDisplayName("Timer")
        .description("Your hi day timer and today's total, with Start and Stop.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular, .accessoryInline])
    }
}

struct TimerWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: GlanceEntry

    var body: some View {
        if let glance = entry.glance {
            switch family {
            case .accessoryInline:
                inline(glance)
            case .accessoryRectangular:
                rectangular(glance)
            default:
                home(glance)
            }
        } else {
            Text("Sign in to hi day to track time.")
                .font(.brand(13, .semibold, relativeTo: .footnote))
                .foregroundStyle(family.isAccessory ? Color.secondary : Brand.inkSoft)
        }
    }

    // MARK: Home screen

    private func home(_ glance: TimerGlance) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            title(glance)
            Spacer(minLength: 0)
            if glance.state == .running, let since = glance.runningSince {
                Text(since, style: .timer)
                    .font(.brandData(26, relativeTo: .title))
                    .monospacedDigit()
                    .foregroundStyle(Brand.sun)
                    .minimumScaleFactor(0.7)
                HStack(spacing: 4) {
                    Text("Today")
                    TodayTotal(glance: glance, date: entry.date).monospacedDigit()
                }
                .font(.brand(12, .semibold, relativeTo: .caption))
                .foregroundStyle(Brand.inkSoft)
            } else {
                TodayTotal(glance: glance, date: entry.date)
                    .font(.brandData(26, relativeTo: .title))
                    .monospacedDigit()
                    .foregroundStyle(Brand.inkSoft)
                    .minimumScaleFactor(0.7)
                Text("Today")
                    .font(.brand(12, .semibold, relativeTo: .caption))
                    .foregroundStyle(Brand.inkSoft)
            }
            Spacer(minLength: 0)
            action(glance)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func title(_ glance: TimerGlance) -> some View {
        switch glance.state {
        case .running:
            HStack(spacing: 6) {
                ProjectDot(colour: glance.colour)
                Text(glance.label ?? "Tracking")
                    .font(.brand(14, .bold, relativeTo: .headline))
                    .foregroundStyle(Brand.chalk)
                    .lineLimit(1)
            }
        case .elsewhere:
            Label("On another device", systemImage: "laptopcomputer")
                .font(.brand(12, .semibold, relativeTo: .caption))
                .foregroundStyle(Brand.inkSoft)
        case .idle:
            HStack(spacing: 6) {
                BrandMark(size: 20, onSun: true)
                Text("hi day")
                    .font(.custom("BricolageGrotesque-ExtraBold", size: 15, relativeTo: .headline))
                    .foregroundStyle(Brand.chalk)
            }
        }
    }

    @ViewBuilder
    private func action(_ glance: TimerGlance) -> some View {
        switch glance.state {
        case .running:
            Button(intent: StopTimerIntent()) {
                Label("Stop", systemImage: "stop.fill")
            }
            .buttonStyle(BrandButtonStyle(kind: .primary, height: 36))
        case .idle where glance.canResume:
            Button(intent: ResumeTimerIntent()) {
                Label(glance.resumeLabel ?? "Start", systemImage: "play.fill")
            }
            .buttonStyle(BrandButtonStyle(kind: .sun, height: 36))
        case .idle:
            // Choosing a Project happens in the app; tapping the widget opens it.
            Text("Open hi day to start")
                .font(.brand(12, .semibold, relativeTo: .caption))
                .foregroundStyle(Brand.inkSoft)
        case .elsewhere:
            EmptyView()
        }
    }

    // MARK: Lock Screen

    @ViewBuilder
    private func rectangular(_ glance: TimerGlance) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if glance.state == .running, let since = glance.runningSince {
                Text(glance.label ?? "Tracking").font(.headline).lineLimit(1)
                Text(since, style: .timer).monospacedDigit()
            } else {
                Text(glance.state == .elsewhere ? "hi day · other device" : "hi day").font(.headline)
                HStack(spacing: 4) {
                    Text("Today")
                    TodayTotal(glance: glance, date: entry.date).monospacedDigit()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func inline(_ glance: TimerGlance) -> some View {
        if glance.state == .running, let since = glance.runningSince {
            Text("\(glance.label ?? "Tracking") ") + Text(since, style: .timer)
        } else if let from = glance.todayCountingFrom(at: entry.date) {
            Text("Today ") + Text(from, style: .timer)
        } else {
            Text("Today \(DurationFormat.clock(glance.todaySeconds(at: entry.date)))")
        }
    }
}

extension TimerGlance {
    /// Shown in the widget gallery and while a widget first loads.
    static var sample: TimerGlance {
        let now = Date.now
        return TimerGlance(
            state: .running, label: "Website", colour: "teal",
            runningSince: now.addingTimeInterval(-47 * 60),
            todaySeconds: 3 * 3600 + 12 * 60, todayAsOf: now, todayTicking: true,
            dayEndsAt: now.addingTimeInterval(8 * 3600),
            resumeLabel: "Website", canResume: true)
    }
}

private extension WidgetFamily {
    var isAccessory: Bool {
        switch self {
        case .accessoryInline, .accessoryRectangular, .accessoryCircular: return true
        default: return false
        }
    }
}
