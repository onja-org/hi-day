import SwiftUI

struct TimerScreen: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    @State private var model: TimerModel
    @State private var pickingTaskFor: Project?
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
        NavigationStack {
            List {
                if let notice = model.connectionNotice() {
                    Section {
                        Label(notice, systemImage: "wifi.slash")
                            .font(.callout)
                    }
                }

                if let notice = model.locationNotice {
                    Section {
                        Label(notice, systemImage: "location")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }

                if let text = model.disclosureText {
                    Section {
                        Label(text, systemImage: "eye")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }

                if model.isBlockedByAllowedApps {
                    Section {
                        Label(
                            "Your organisation tracks time from the desktop app. Open hiday on your computer to start a timer.",
                            systemImage: "desktopcomputer")
                            .font(.callout)
                    }
                }

                Section {
                    TimerHeader(model: model)
                }

                if model.projectsEnabled {
                    projectsSection
                }

                TodaySection(entries: model.todayEntries)
            }
            .listStyle(.insetGrouped)
            .navigationTitle(model.session.organisationName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { accountMenu }
            .refreshable { await model.refresh(forceSettings: true) }
            .overlay {
                if !model.isLoaded { ProgressView() }
            }
        }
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
        .alert("Timer stopped", isPresented: limitShown, presenting: model.limitMessage) { _ in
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

    private var projectsSection: some View {
        Section("Projects") {
            if model.projects.isEmpty && model.isLoaded {
                Text("You're not on any projects yet. Ask your manager to add you to one.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            ForEach(model.projects) { project in
                ProjectRow(project: project, model: model) {
                    tapped(project)
                }
            }
        }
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

    @ToolbarContentBuilder
    private var accountMenu: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                Section(model.session.email) {
                    if let url = model.webAppURL {
                        Button {
                            openURL(url)
                        } label: {
                            Label("Open hiday on the web", systemImage: "safari")
                        }
                    }
                    Button(role: .destructive) {
                        Task { await logOut() }
                    } label: {
                        Label("Log out", systemImage: "rectangle.portrait.and.arrow.right")
                    }
                }
            } label: {
                Image(systemName: "person.crop.circle")
            }
        }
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

/// The big clock and the controls for this phone's own timer.
private struct TimerHeader: View {
    let model: TimerModel

    var body: some View {
        VStack(spacing: 12) {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                VStack(spacing: 4) {
                    Text(DurationFormat.clock(model.clock.todaySeconds(at: context.date)))
                        .font(.system(size: 52, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                        .contentTransition(.numericText())
                    Text("Today")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            status

            controls

            if model.pendingCount > 0 && model.isReachable {
                Label("Syncing \(model.pendingCount) change\(model.pendingCount == 1 ? "" : "s")…", systemImage: "arrow.triangle.2.circlepath")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
    }

    @ViewBuilder
    private var status: some View {
        if let entry = model.running {
            HStack(spacing: 6) {
                Circle()
                    .fill(ProjectColour.color(named: model.project(id: entry.projectId)?.colour))
                    .frame(width: 10, height: 10)
                Text(model.projectsEnabled ? model.label(for: entry) : "Tracking")
                    .font(.headline)
            }
        } else if model.elsewhereRunning {
            Label("A timer is running on another device.", systemImage: "laptopcomputer")
                .font(.footnote)
                .foregroundStyle(.secondary)
        } else if model.projectsEnabled && model.isLoaded && model.resumeProject == nil {
            Text("Tap a project to start tracking.")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
    }

    /// One toggle, as on the desktop: Stop while running, otherwise Play,
    /// which picks the last Project back up. There is no separate pause —
    /// on the device routes a pause ends the entry, exactly like a stop.
    @ViewBuilder
    private var controls: some View {
        Group {
            if model.running != nil {
                Button(role: .destructive) {
                    Task { await model.stop() }
                } label: {
                    Label("Stop", systemImage: "stop.fill").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
            } else if model.isLoaded && (!model.projectsEnabled || model.resumeProject != nil) {
                Button {
                    Task { await model.resume() }
                } label: {
                    Label(playTitle, systemImage: "play.fill").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.isBlockedByAllowedApps)
            }
        }
        .controlSize(.large)
    }

    private var playTitle: String {
        guard model.projectsEnabled, let project = model.resumeProject else { return "Start" }
        return "Resume \(project.name)"
    }
}

private struct ProjectRow: View {
    let project: Project
    let model: TimerModel
    let onTap: () -> Void

    private var isRunningHere: Bool {
        model.running.map { $0.projectId == project.id } ?? false
    }

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 12) {
                Circle()
                    .fill(ProjectColour.color(named: project.colour))
                    .frame(width: 12, height: 12)
                Text(project.name)
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                Spacer()
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text(DurationFormat.short(model.clock.seconds(forProject: project.id, at: context.date)))
                        .font(.callout)
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
                Image(systemName: isRunningHere ? "stop.circle.fill" : "play.circle")
                    .font(.title2)
                    .foregroundStyle(isRunningHere ? Color.red : Color.accentColor)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.isBlockedByAllowedApps)
    }
}

private struct TodaySection: View {
    let entries: [TimesheetEntry]

    var body: some View {
        Section("Today") {
            if entries.isEmpty {
                Text("No time tracked yet today.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            ForEach(entries) { entry in
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Circle()
                        .fill(ProjectColour.color(named: entry.projectColour))
                        .frame(width: 8, height: 8)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.projectName ?? "Time")
                            .font(.callout)
                        if let task = entry.taskName {
                            Text(task).font(.caption).foregroundStyle(.secondary)
                        }
                        Text(range(of: entry))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if let seconds = entry.durationSeconds {
                        Text(DurationFormat.short(seconds))
                            .font(.callout)
                            .monospacedDigit()
                    } else {
                        Text("Running")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.green)
                    }
                }
            }
        }
    }

    private func range(of entry: TimesheetEntry) -> String {
        let start = entry.startedAt.formatted(date: .omitted, time: .shortened)
        guard let end = entry.endedAt else { return "\(start) – now" }
        return "\(start) – \(end.formatted(date: .omitted, time: .shortened))"
    }
}
