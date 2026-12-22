import SwiftUI

@MainActor
struct TimerScreen: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    @State private var model: TimerModel
    @State private var pickingTaskFor: Project?
    @State private var projectSearch = ""
    @State private var confirmingLogout = false
    @State private var unsyncedAtLogout = 0
    @State private var connectivity = Connectivity()

    /// How often the open screen re-reads the timer, as the desktop does.
    private static let pollInterval: Duration = .seconds(15)

    init(session: StoredSession) {
        // Shared with the Lock Screen and widget buttons (`TimerHub`).
        _model = State(initialValue: TimerHub.shared.model(for: session))
    }

    var body: some View {
        VStack(spacing: 0) {
            BrandTitleBar { accountMenu }

            ScrollView {
                VStack(spacing: 20) {
                    notices

                    if hasProjects {
                        ProjectTimerCard(model: model, onPickTask: pickTaskForCurrentProject)
                    } else {
                        SimpleTimerCard(model: model)
                    }

                    // Projects on: the list of Projects to track. Projects
                    // off: only the timer, with no time-entry history.
                    if hasProjects {
                        projectsSection
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 16)
                .padding(.bottom, 24)
            }
            .refreshable { await model.refresh(forceSettings: true) }
            .overlay {
                if !model.isLoaded { ProgressView().tint(Brand.ink) }
            }

            SyncBar(model: model)
        }
        .background(Brand.chalk.ignoresSafeArea())
        .tint(Brand.volt)
        .sheet(item: $pickingTaskFor) { project in
            TaskPicker(project: project, model: model) { task in
                pickingTaskFor = nil
                Task { await model.start(project: project, task: task) }
            }
        }
        .alert("Something went wrong", isPresented: errorShown, presenting: model.errorMessage) { _ in
            Button("OK", role: .cancel) {}
        } message: { message in
            Text(message)
        }
        .alert("Your timer has stopped", isPresented: limitShown, presenting: model.limitMessage) { _ in
            Button("OK", role: .cancel) {}
        } message: { message in
            Text(message)
        }
        .confirmationDialog(
            "Some of your time hasn't synced yet",
            isPresented: $confirmingLogout,
            titleVisibility: .visible
        ) {
            Button("Log out anyway", role: .destructive) {
                Task { await app.signOut() }
            }
            Button("Stay logged in", role: .cancel) {}
        } message: {
            Text("\(unsyncedAtLogout) timer change\(unsyncedAtLogout == 1 ? "" : "s") from this phone haven't reached hiday yet. They stay saved on this phone and sync the next time you log in here.")
        }
        .onAppear {
            connectivity.start { Task { await model.refresh() } }
        }
        .onDisappear { connectivity.stop() }
        .task(id: scenePhase) {
            model.onSignedOut = { message in app.signedOutRemotely(message: message) }
            guard scenePhase == .active else { return }
            // On screen is the only time iOS lets a Live Activity start: one
            // for a timer started from the widget is started now.
            model.showGlance(force: true)
            // Polls only while the app is on screen; iOS suspends it otherwise.
            await model.refresh()
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.pollInterval)
                if Task.isCancelled { break }
                await model.refresh()
            }
        }
    }

    @ViewBuilder
    private var notices: some View {
        if let notice = model.connectionNotice() {
            BrandNotice(text: notice, systemImage: "wifi.slash", tone: .warning)
        }
        if model.isBlockedByAllowedApps {
            BrandNotice(
                text: "Your organisation tracks time from the desktop app. Open hi day on your computer to start a timer.",
                systemImage: "desktopcomputer")
        }
        if let notice = model.locationNotice {
            BrandNotice(text: notice, systemImage: "location")
        }
        if let text = model.disclosureText {
            BrandNotice(text: text, systemImage: "eye")
        }
    }

    /// The project design (Task tile, search, project list) only when
    /// there is something to pick; otherwise the simple timer card.
    private var hasProjects: Bool {
        model.projectsEnabled && !model.projects.isEmpty
    }

    private var shownProjects: [Project] {
        let query = projectSearch.trimmingCharacters(in: .whitespaces)
        guard !query.isEmpty else { return model.projects }
        return model.projects.filter { $0.name.localizedCaseInsensitiveContains(query) }
    }

    private var projectsSection: some View {
        VStack(spacing: 10) {
            if !model.projects.isEmpty {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(Brand.ink)
                    TextField("Search projects", text: $projectSearch)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .foregroundStyle(Brand.ink)
                    if !projectSearch.isEmpty {
                        Button {
                            projectSearch = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(Brand.inkMuted)
                        }
                        .accessibilityLabel("Clear search")
                    }
                }
                .brandField()
                .overlay(
                    RoundedRectangle(cornerRadius: Brand.radiusSmall, style: .continuous)
                        .strokeBorder(Brand.ink, lineWidth: 3))
            }

            BrandSectionLabel("\(model.session.organisationName) · \(model.projects.count)")
                .padding(.top, 4)

            if model.projects.isEmpty && model.isLoaded {
                Text("You're not on any projects yet. Ask your manager to add you to one.")
                    .font(.brand(15, relativeTo: .callout))
                    .foregroundStyle(Brand.inkMuted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
                    .brandCard()
            } else if shownProjects.isEmpty {
                Text("No projects match \u{201C}\(projectSearch)\u{201D}.")
                    .font(.brand(15, relativeTo: .callout))
                    .foregroundStyle(Brand.inkMuted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 4)
            }

            ForEach(shownProjects) { project in
                ProjectRow(project: project, model: model) {
                    tapped(project)
                }
            }
        }
    }

    /// The Task tile: pick a task on the running Project (or the one Play
    /// picks back up), which starts it on that task.
    private var pickTaskForCurrentProject: (() -> Void)? {
        let current = model.running.flatMap { model.project(id: $0.projectId) } ?? model.resumeProject
        guard let project = current, (project.taskCount ?? 0) > 0, !model.isBlockedByAllowedApps else { return nil }
        return { pickingTaskFor = project }
    }

    private func tapped(_ project: Project) {
        if let running = model.running, running.projectId == project.id {
            Task { await model.stop() }
        } else if (project.taskCount ?? 0) > 0 {
            pickingTaskFor = project
        } else {
            Task { await model.start(project: project, task: nil) }
        }
    }

    /// The desktop tray menu's items, as far as a phone has them
    /// (desktop/src/main/tray-menu.ts): the timer, the account, the web app,
    /// then the app itself. Open hi day, Check for updates and Quit have no
    /// meaning on a phone.
    private var accountMenu: some View {
        Menu {
            Section {
                if model.running != nil {
                    Button {
                        Task { await model.stop() }
                    } label: {
                        Label("Stop timer", systemImage: "stop.fill")
                    }
                } else if canStartFromMenu {
                    Button {
                        Task { await model.resume() }
                    } label: {
                        Label("Start timer", systemImage: "play.fill")
                    }
                }
                if let url = webLink("/open/notes") {
                    Button {
                        openURL(url)
                    } label: {
                        Label("Add time note…", systemImage: "square.and.pencil")
                    }
                }
            }

            Section {
                Text("Signed in as \(model.session.name.isEmpty ? model.session.email : model.session.name)")
                if !model.session.name.isEmpty {
                    Text(model.session.email)
                }
                Text(model.session.organisationName)
                Button(role: .destructive) {
                    Task { await logOut() }
                } label: {
                    Label("Sign out…", systemImage: "rectangle.portrait.and.arrow.right")
                }
            }

            Section {
                if let url = webLink("/dashboard") {
                    Button {
                        openURL(url)
                    } label: {
                        Label("Open dashboard", systemImage: "chart.bar")
                    }
                }
                if let url = webLink("/open/timesheet") {
                    Button {
                        openURL(url)
                    } label: {
                        Label("Add/Edit time", systemImage: "calendar.badge.clock")
                    }
                }
            }

            Section {
                if let settings = URL(string: UIApplication.openSettingsURLString) {
                    Button {
                        openURL(settings)
                    } label: {
                        Label("Settings", systemImage: "gearshape")
                    }
                }
                // Admins only. Deleting happens on the web, where the owner
                // confirms it by email and the account and its data are
                // erased; this phone is signed out when that's done.
                if model.isAdmin, let url = webLink("/open/delete-account") {
                    Button(role: .destructive) {
                        openURL(url)
                    } label: {
                        Label("Delete account…", systemImage: "trash")
                    }
                }
                Text("hi day \(AppInfo.version)")
            }

        } label: {
            BrandAvatar(name: model.session.name.isEmpty ? model.session.email : model.session.name)
                .frame(minWidth: 44, minHeight: 44)
        }
        .accessibilityLabel("Account")
    }

    /// The same rule as the timer card's Play button.
    private var canStartFromMenu: Bool {
        model.isLoaded && !model.isBlockedByAllowedApps
            && (!model.projectsEnabled || model.resumeProject != nil)
    }

    /// A page of the web app, as the desktop's tray menu links it.
    private func webLink(_ path: String) -> URL? {
        guard let base = model.webAppURL?.absoluteString else { return nil }
        let trimmed = base.hasSuffix("/") ? String(base.dropLast()) : base
        return URL(string: trimmed + path)
    }

    /// Sends anything waiting first; if some still can't go, asks before
    /// logging out (it stays on the phone for this person's next login).
    private func logOut() async {
        let waiting = await model.flushBeforeSignOut()
        if waiting > 0 {
            unsyncedAtLogout = waiting
            confirmingLogout = true
        } else {
            await app.signOut()
        }
    }

    private var errorShown: Binding<Bool> {
        Binding(get: { model.errorMessage != nil }, set: { if !$0 { model.errorMessage = nil } })
    }

    private var limitShown: Binding<Bool> {
        Binding(get: { model.limitMessage != nil }, set: { if !$0 { model.limitMessage = nil } })
    }
}

/// The timer card when there are Projects: ink with a sun shadow; "Hi, name." and the
/// state pill; the Project, this session's clock in JetBrains Mono (sun
/// while running) and the square Play/Stop toggle; then the Today and Task
/// tiles.
@MainActor
private struct ProjectTimerCard: View {
    let model: TimerModel
    /// Opens the task picker for `focusProject`; nil when it has no tasks.
    let onPickTask: (() -> Void)?

    private var greeting: String {
        let first = model.session.name.split(separator: " ").first.map(String.init) ?? ""
        return first.isEmpty ? "Hi there." : "Hi, \(first)."
    }

    private var isRunning: Bool { model.running != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .center) {
                Text(greeting)
                    .font(.brandDisplay(22, relativeTo: .title2))
                    .tracking(-0.6)
                    .lineLimit(1)
                Spacer(minLength: 8)
                StatePill(text: pillText)
            }

            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(caption)
                        .font(.brand(15, .medium, relativeTo: .subheadline))
                        .foregroundStyle(Brand.inkSoft)
                        .lineLimit(1)
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        Text(DurationFormat.paddedClock(isRunning ? model.clock.openSeconds(at: context.date) : 0))
                            .font(.brandData(42, relativeTo: .largeTitle))
                            .tracking(-1.6)
                            .monospacedDigit()
                            .lineLimit(1)
                            .minimumScaleFactor(0.6)
                            .foregroundStyle(isRunning ? Brand.sun : Brand.inkSoft)
                    }
                }
                Spacer(minLength: 0)
                toggle
            }

            HStack(spacing: 8) {
                StatTile(label: "Today") {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        Text(DurationFormat.paddedClock(model.clock.todaySeconds(at: context.date)))
                            .font(.brandData(17, relativeTo: .body))
                            .monospacedDigit()
                    }
                }
                if model.projectsEnabled {
                    Button {
                        onPickTask?()
                    } label: {
                        StatTile(label: "Task") {
                            HStack(spacing: 4) {
                                Text(taskName)
                                    .font(.brand(16, .extraBold))
                                    .lineLimit(1)
                                if onPickTask != nil {
                                    Spacer(minLength: 0)
                                    Image(systemName: "chevron.down")
                                        .font(.system(size: 11, weight: .bold))
                                        .foregroundStyle(Brand.inkSoft)
                                }
                            }
                        }
                    }
                    .buttonStyle(RowPressStyle())
                    .disabled(onPickTask == nil)
                    .accessibilityLabel("Task: \(taskName)")
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .brandCard(hero: true)
        // Room for the sun shadow, which sits outside the card.
        .padding(.trailing, 5)
        .padding(.bottom, 5)
    }

    private var pillText: String {
        if isRunning { return "Tracking" }
        return model.elsewhereRunning ? "Other device" : "Stopped"
    }

    private var caption: String {
        if let entry = model.running {
            return model.projectsEnabled ? model.label(for: entry) : "Tracking time"
        }
        if model.elsewhereRunning { return "Running on another device" }
        guard model.projectsEnabled else { return "Not tracking" }
        return model.resumeProject?.name ?? "Pick a project to start"
    }

    private var taskName: String {
        guard let entry = model.running, entry.taskId != nil else { return "No task" }
        return model.todayEntries.first { $0.id == entry.id }?.taskName ?? "Task"
    }

    /// One toggle, as on the desktop: Stop while running, otherwise Play,
    /// which picks the last Project back up. There is no separate pause —
    /// on the device routes a pause ends the entry, exactly like a stop.
    @ViewBuilder
    private var toggle: some View {
        if isRunning {
            Button {
                Task { await model.stop() }
            } label: {
                Label("Stop timer", systemImage: "stop.fill")
            }
            .buttonStyle(TimerToggleStyle(isRunning: true))
        } else if model.isLoaded && (!model.projectsEnabled || model.resumeProject != nil) {
            Button {
                Task { await model.resume() }
            } label: {
                Label(playTitle, systemImage: "play.fill")
            }
            .buttonStyle(TimerToggleStyle(isRunning: false))
            .disabled(model.isBlockedByAllowedApps)
        }
    }

    private var playTitle: String {
        guard model.projectsEnabled, let project = model.resumeProject else { return "Start timer" }
        return "Resume \(project.name)"
    }
}

/// The timer card when there are no Projects to pick from: "Hi, name.",
/// today's total in JetBrains Mono (sun while running) and one square
/// Play/Stop toggle.
@MainActor
private struct SimpleTimerCard: View {
    let model: TimerModel

    private var greeting: String {
        let first = model.session.name.split(separator: " ").first.map(String.init) ?? ""
        return first.isEmpty ? "Hi there." : "Hi, \(first)."
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center) {
                Text(greeting)
                    .font(.brandDisplay(22, relativeTo: .title2))
                    .tracking(-0.6)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if model.running != nil {
                    StatePill(text: "Tracking")
                } else if model.elsewhereRunning {
                    StatePill(text: "Other device")
                }
            }

            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    caption
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        Text(DurationFormat.clock(model.clock.todaySeconds(at: context.date)))
                            .font(.brandData(44, relativeTo: .largeTitle))
                            .tracking(-1.5)
                            .monospacedDigit()
                            .lineLimit(1)
                            .minimumScaleFactor(0.6)
                            .foregroundStyle(model.running != nil ? Brand.sun : Brand.inkSoft)
                            .contentTransition(.numericText())
                    }
                }
                Spacer(minLength: 0)
                toggle
            }

            if let hint {
                Text(hint)
                    .font(.brand(14, .medium, relativeTo: .footnote))
                    .foregroundStyle(Brand.inkSoft)
            }
        }
        .padding(.horizontal, 18)
        .padding(.top, 16)
        .padding(.bottom, 18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .brandCard(hero: true)
        // Room for the sun shadow, which sits outside the card.
        .padding(.trailing, 5)
        .padding(.bottom, 5)
    }

    @ViewBuilder
    private var caption: some View {
        if let entry = model.running {
            HStack(spacing: 6) {
                Circle()
                    .fill(ProjectColour.color(named: model.project(id: entry.projectId)?.colour))
                    .frame(width: 8, height: 8)
                Text(model.projectsEnabled ? model.label(for: entry) : "Tracking time")
                    .lineLimit(1)
            }
            .font(.brand(14, .semibold, relativeTo: .subheadline))
            .foregroundStyle(Brand.inkSoft)
        } else {
            Text("Today")
                .font(.brand(14, .semibold, relativeTo: .subheadline))
                .foregroundStyle(Brand.inkSoft)
        }
    }

    /// One toggle, as on the desktop: Stop while running, otherwise Play,
    /// which picks the last Project back up. There is no separate pause —
    /// on the device routes a pause ends the entry, exactly like a stop.
    @ViewBuilder
    private var toggle: some View {
        if model.running != nil {
            Button {
                Task { await model.stop() }
            } label: {
                Label("Stop timer", systemImage: "stop.fill")
            }
            .buttonStyle(TimerToggleStyle(isRunning: true))
        } else if model.isLoaded && (!model.projectsEnabled || model.resumeProject != nil) {
            Button {
                Task { await model.resume() }
            } label: {
                Label(playTitle, systemImage: "play.fill")
            }
            .buttonStyle(TimerToggleStyle(isRunning: false))
            .disabled(model.isBlockedByAllowedApps)
        }
    }

    private var playTitle: String {
        guard model.projectsEnabled, let project = model.resumeProject else { return "Start timer" }
        return "Resume \(project.name)"
    }

    private var hint: String? {
        if model.running != nil { return nil }
        if model.elsewhereRunning { return "A timer is running on another device." }
        guard model.isLoaded, model.projectsEnabled else { return nil }
        if let project = model.resumeProject { return "Play picks up \(project.name)." }
        return "Tap a project below to start tracking."
    }
}

/// A raised tile under the clock (`.timer-stat`).
private struct StatTile<Value: View>: View {
    let label: String
    @ViewBuilder var value: () -> Value

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label.uppercased())
                .font(.brand(11, .extraBold, relativeTo: .caption2))
                .tracking(0.9)
                .foregroundStyle(Brand.inkSoft)
            value()
                .foregroundStyle(Brand.chalk)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Brand.inkRaised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

/// The uppercase pill on the timer card (`.state-pill`).
private struct StatePill: View {
    let text: String

    var body: some View {
        HStack(spacing: 6) {
            RoundedRectangle(cornerRadius: 2).frame(width: 7, height: 7)
            Text(text.uppercased())
                .font(.brand(11, .extraBold, relativeTo: .caption2))
                .tracking(0.9)
        }
        .foregroundStyle(Brand.chalk)
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .overlay(Capsule().strokeBorder(Brand.chalk, lineWidth: 2))
    }
}

/// A project in the desktop's list: its own white row; the current one
/// (running, or the one Play picks back up) sun-tinted with a 3pt ink
/// border.
@MainActor
private struct ProjectRow: View {
    let project: Project
    let model: TimerModel
    let onTap: () -> Void

    private var isRunningHere: Bool {
        model.running.map { $0.projectId == project.id } ?? false
    }

    private var isCurrent: Bool {
        if let running = model.running { return running.projectId == project.id }
        return model.resumeProject?.id == project.id
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Brand.radiusSmall, style: .continuous)
        Button(action: onTap) {
            HStack(spacing: 12) {
                MiniToggle(isRunning: isRunningHere, isCurrent: isCurrent)
                Text(project.name)
                    .font(.brand(16, isCurrent ? .extraBold : .semibold))
                    .foregroundStyle(Brand.ink)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 8)
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text(DurationFormat.hoursMinutes(model.clock.seconds(forProject: project.id, at: context.date)))
                        .font(.brandData(15, relativeTo: .callout))
                        .monospacedDigit()
                        .foregroundStyle(Brand.ink)
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 56)
            .background(isCurrent ? Brand.sunTint : .white, in: shape)
            .overlay(shape.strokeBorder(Brand.ink, lineWidth: isCurrent ? 3 : 0))
            .contentShape(shape)
        }
        .buttonStyle(RowPressStyle())
        .disabled(model.isBlockedByAllowedApps)
        .accessibilityLabel(isRunningHere ? "Stop \(project.name)" : "Start \(project.name)")
    }
}

/// The small square play/stop on a project row: white normally, sun on the
/// current project, volt with a stop square while it runs.
private struct MiniToggle: View {
    let isRunning: Bool
    let isCurrent: Bool

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        Image(systemName: isRunning ? "stop.fill" : "play.fill")
            .font(.system(size: 11, weight: .black))
            .foregroundStyle(Brand.ink)
            .frame(width: 30, height: 30)
            .background(isRunning ? Brand.volt : (isCurrent ? Brand.sun : .white), in: shape)
            .overlay(shape.strokeBorder(Brand.ink, lineWidth: 2))
    }
}

private struct RowPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.75 : 1)
            .scaleEffect(configuration.isPressed ? 0.99 : 1)
    }
}

private struct BrandDivider: View {
    var body: some View {
        Rectangle().fill(Brand.inkSoft).frame(height: 1.5).padding(.leading, 16)
    }
}

/// The desktop's footer: how the phone's changes stand with the server.
@MainActor
private struct SyncBar: View {
    let model: TimerModel

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: icon)
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(iconColour)
            Text(text)
                .font(.brand(13, .semibold, relativeTo: .footnote))
                .foregroundStyle(model.isReachable ? Brand.inkMuted : Brand.error)
            Spacer()
        }
        .padding(.horizontal, 16)
        .frame(height: 44)
        .background(Color.white.ignoresSafeArea(edges: .bottom))
        .overlay(alignment: .top) {
            Rectangle().fill(Brand.ink).frame(height: 3)
        }
    }

    private var text: String {
        if !model.isReachable {
            return model.pendingCount > 0
                ? "Offline · \(model.pendingCount) change\(model.pendingCount == 1 ? "" : "s") waiting"
                : "Offline"
        }
        if model.pendingCount > 0 {
            return "Syncing \(model.pendingCount) change\(model.pendingCount == 1 ? "" : "s")…"
        }
        return "Synced"
    }

    private var icon: String {
        if !model.isReachable { return "wifi.slash" }
        return model.pendingCount > 0 ? "arrow.triangle.2.circlepath" : "checkmark"
    }

    private var iconColour: Color {
        if !model.isReachable { return Brand.error }
        return model.pendingCount > 0 ? Brand.inkMuted : Brand.success
    }
}
