import Foundation
import Observation

/// The signed-in screen's state: Projects, the running timer, today's time.
///
/// The server is the authority on the timer (ADR-0006): every action is a
/// request, and the screen shows what the server answers. Nothing ticks in
/// the background — the clock is drawn from the last answer plus the time
/// since it arrived, so a suspended app is right again the moment it opens.
@MainActor
@Observable
final class TimerModel {
    let session: StoredSession

    private(set) var isLoaded = false
    private(set) var projectsEnabled = true
    private(set) var projects: [Project] = []
    private(set) var current: CurrentTimer?
    private(set) var clock = TimerClock()
    private(set) var todayEntries: [TimesheetEntry] = []
    private(set) var allowedApps = "all"
    private(set) var disclosureText: String?
    private(set) var webAppURL: URL?
    /// An action is in flight; buttons are disabled until it settles.
    private(set) var isBusy = false

    /// Shown in an alert, then cleared.
    var errorMessage: String?
    /// The organisation's daily or weekly limit stopped the timer.
    var limitMessage: String?

    /// Called when the server no longer accepts this phone's token.
    var onSignedOut: (@MainActor (String) -> Void)?

    private let client: APIClient
    private var organisationZone: TimeZone = .current
    private var lastLimitKey: String?
    private var remindedEntryId: String?
    private var lastHeartbeat: Date = .distantPast
    private var settingsLoadedAt: Date = .distantPast

    /// Settings change rarely; re-read them now and then rather than every poll.
    private static let settingsRefreshInterval: TimeInterval = 10 * 60
    private static let heartbeatInterval: TimeInterval = 60

    init(session: StoredSession) {
        self.session = session
        self.client = APIClient(baseURL: session.serverURL, deviceToken: session.deviceToken)
    }

    // MARK: Derived state

    var runningEntry: TimeEntry? { current?.entry }
    /// A timer on the web or another device, when this phone has none.
    var elsewhereEntry: TimeEntry? { runningEntry == nil ? current?.elsewhere : nil }
    /// The organisation only allows the desktop app; the server refuses starts.
    var isBlockedByAllowedApps: Bool { allowedApps == "desktop_only" }

    func project(id: String?) -> Project? {
        guard let id else { return nil }
        return projects.first { $0.id == id }
    }

    /// What Play starts when nothing is running: the Project and Task this
    /// phone last tracked, if that Project is still on the list. Pausing
    /// ends the entry on the device routes (the server's `pause` is a
    /// stop), so "resume" is simply starting that again — as the desktop's
    /// play button does.
    var resumeProject: Project? {
        project(id: UserDefaults.standard.string(forKey: lastProjectKey))
    }

    private var lastProjectKey: String { "last-project-\(session.deviceId)" }
    private var lastTaskKey: String { "last-task-\(session.deviceId)" }

    private func rememberLastTracked(projectId: String?, taskId: String?) {
        UserDefaults.standard.set(projectId, forKey: lastProjectKey)
        UserDefaults.standard.set(taskId, forKey: lastTaskKey)
    }

    // MARK: Loading

    /// Everything the screen needs. Settings are re-read when stale or forced.
    func refresh(forceSettings: Bool = false) async {
        if forceSettings || Date.now.timeIntervalSince(settingsLoadedAt) > Self.settingsRefreshInterval {
            await loadSettings()
        }
        await refreshTimer()
        await sendHeartbeatIfDue()
        isLoaded = true
    }

    private func loadSettings() async {
        do {
            async let setting = client.projectsSetting()
            async let policy = client.idlePolicy()
            async let capture = client.captureSettings()
            let (projectsSetting, idlePolicy, captureSettings) = try await (setting, policy, capture)

            projectsEnabled = projectsSetting.projectsEnabled
            if let zone = idlePolicy.timezone.flatMap(TimeZone.init(identifier:)) {
                organisationZone = zone
            }
            allowedApps = captureSettings.allowedApps ?? "all"
            webAppURL = captureSettings.webAppUrl.flatMap(URL.init(string:))

            if projectsEnabled {
                projects = try await client.projects()
            } else {
                projects = []
            }

            if captureSettings.consent?.required == true {
                let disclosure = try await client.disclosure()
                disclosureText = disclosure.required ? disclosure.text : nil
            } else {
                disclosureText = nil
            }
            settingsLoadedAt = .now
        } catch {
            handle(error, alert: false)
        }
    }

    /// Re-reads the timer. A background read never raises an alert: it
    /// repeats every 15 seconds, and a failing one would raise it on every
    /// poll. The running entry is applied even if the totals can't be read.
    private func refreshTimer() async {
        let current: CurrentTimer
        do {
            current = try await client.current()
        } catch {
            handle(error, alert: false)
            return
        }
        let receivedAt = Date.now
        // Today in the organisation's zone, on the server's clock.
        let dayStart = DayBoundary.startOfDay(containing: current.now, in: organisationZone)
        async let totals = client.totals(from: dayStart, to: current.now)
        async let entries = client.entries(from: dayStart, to: current.now)

        var completed: CompletedTotals?
        do {
            completed = try await totals
        } catch {
            handle(error, alert: false)
        }
        apply(current, receivedAt: receivedAt, completed: completed)

        do {
            todayEntries = try await entries.sorted { $0.startedAt > $1.startedAt }
        } catch {
            handle(error, alert: false)
        }
    }

    private func apply(_ current: CurrentTimer, receivedAt: Date, completed: CompletedTotals?) {
        self.current = current
        var clock = self.clock
        if let completed {
            clock.completedSeconds = completed.workedSeconds
            clock.completedByProject = Dictionary(
                completed.projects.map { ($0.projectId, $0.seconds) },
                uniquingKeysWith: +)
        }
        let open = current.entry ?? current.elsewhere
        clock.openSeconds = current.workedSeconds ?? 0
        clock.readAt = receivedAt
        clock.isTicking = open != nil
        clock.hasRunningEntry = current.entry != nil
        clock.runningProjectId = current.entry?.projectId
        self.clock = clock

        showLimitIfNew(current.limitReached)
        updateReminders()
    }

    private func showLimitIfNew(_ limit: LimitReached?) {
        guard let limit else {
            lastLimitKey = nil
            return
        }
        let key = "\(limit.kind):\(limit.limitHours)"
        guard key != lastLimitKey else { return }
        lastLimitKey = key
        let hours = limit.limitHours.formatted(.number.precision(.fractionLength(0...1)))
        let period = limit.kind == "weekly" ? "weekly" : "daily"
        limitMessage = "Your timer was stopped because you reached your organisation's \(period) limit of \(hours) hours."
    }

    private func updateReminders() {
        guard let entry = runningEntry else {
            if remindedEntryId != nil {
                TimerReminders.cancelAll()
                remindedEntryId = nil
            }
            return
        }
        guard remindedEntryId != entry.id else { return }
        remindedEntryId = entry.id
        TimerReminders.schedule(startedAt: entry.startedAt, label: label(for: entry))
    }

    func label(for entry: TimeEntry) -> String {
        project(id: entry.projectId)?.name ?? "Your timer"
    }

    // MARK: Heartbeat

    /// Keeps the Devices page showing this phone as active while it's open.
    private func sendHeartbeatIfDue() async {
        guard Date.now.timeIntervalSince(lastHeartbeat) >= Self.heartbeatInterval else { return }
        do {
            try await client.heartbeat()
            lastHeartbeat = .now
        } catch {
            handle(error, alert: false)
        }
    }

    // MARK: Actions

    func tasks(for project: Project) async -> [ProjectTask] {
        do {
            return try await client.tasks(projectId: project.id).filter { $0.status == "open" }
        } catch {
            handle(error)
            return []
        }
    }

    /// Starts tracking `project` (or no Project, when the organisation has
    /// none). If this phone is already tracking, switches instead, which
    /// ends the running entry and starts the next in one step.
    func start(project: Project?, task: ProjectTask?) async {
        await start(projectId: project?.id, taskId: task?.id)
    }

    /// Play with nothing running: the last Project and Task again, or a
    /// plain start when the organisation doesn't use Projects.
    func resume() async {
        if projectsEnabled {
            guard let project = resumeProject else { return }
            await start(projectId: project.id, taskId: UserDefaults.standard.string(forKey: lastTaskKey))
        } else {
            await start(projectId: nil, taskId: nil)
        }
    }

    private func start(projectId: String?, taskId: String?) async {
        await perform {
            if self.runningEntry != nil {
                _ = try await self.client.switchTo(
                    projectId: projectId, taskId: taskId,
                    stopOpId: Self.newOperationId(), startOpId: Self.newOperationId())
            } else {
                _ = try await self.client.start(
                    projectId: projectId, taskId: taskId, opId: Self.newOperationId())
            }
            self.rememberLastTracked(projectId: projectId, taskId: taskId)
            // Asked only once the start has landed, so the system prompt
            // never delays the instant the server records as the start.
            await TimerReminders.requestPermission()
        }
    }

    func stop() async {
        guard let entry = runningEntry else { return }
        await perform {
            _ = try await self.client.stop(entryId: entry.id, opId: Self.newOperationId())
        }
    }

    /// Runs one timer action, then re-reads the timer so the screen shows
    /// what the server decided — including when it refused.
    private func perform(_ action: @escaping () async throws -> Void) async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            try await action()
        } catch {
            handle(error)
        }
        await refreshTimer()
    }

    private static func newOperationId() -> String {
        UUID().uuidString.lowercased()
    }

    // MARK: Errors

    /// A signed-out answer always signs out. Anything else becomes an alert
    /// only for something the person just did (`alert`).
    private func handle(_ error: Error, alert: Bool = true) {
        let apiError = error as? APIError ?? .unreadableResponse
        if case .signedOut(let message) = apiError {
            TimerReminders.cancelAll()
            onSignedOut?(message)
            return
        }
        if alert {
            errorMessage = apiError.errorDescription
        }
    }
}
