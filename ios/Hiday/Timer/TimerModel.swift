import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Observation

/// The signed-in screen's state: Projects, the running timer, today's time.
///
/// The server is the authority on the timer (ADR-0006). A tap is recorded in
/// the offline queue first (`TimerQueue`), shown at once, and then sent;
/// whatever the server answers replaces what the phone guessed. With no
/// signal the screen runs from the last answer it had (`OfflineSnapshot`)
/// plus the taps still waiting, and nothing is lost: the queue replays them
/// with their real times when the server is back (ADR-0025, ADR-0041).
@MainActor
@Observable
final class TimerModel {
    let session: StoredSession

    private(set) var isLoaded = false
    private(set) var projectsEnabled = true
    private(set) var projects: [Project] = []
    private(set) var clock = TimerClock()
    private(set) var todayEntries: [TimesheetEntry] = []
    private(set) var allowedApps = "all"
    private(set) var disclosureText: String?
    private(set) var webAppURL: URL?

    /// This phone's running entry — the server's, or one started offline.
    private(set) var running: LocalEntry?
    /// A timer on the web or another device, when this phone has none.
    private(set) var elsewhereRunning = false

    /// Whether the last request reached the server.
    private(set) var isReachable = true
    private(set) var lastHeardFromServer: Date?
    /// Taps waiting to reach the server.
    private(set) var pendingCount = 0

    /// Shown in an alert, then cleared.
    var errorMessage: String?
    /// The organisation's daily or weekly limit stopped the timer.
    var limitMessage: String?

    /// Called when the server no longer accepts this phone's token.
    var onSignedOut: (@MainActor (String) -> Void)?
    /// Off in tests, where the system prompt would wait for a tap forever.
    var asksForNotificationPermission = true

    private let client: APIClient
    private let queue: TimerQueue
    private let snapshots: SnapshotStore
    private var organisationZone: TimeZone = .current
    /// The server's clock minus the phone's, from the last `/current`.
    private var serverOffset: TimeInterval = 0
    private var dayStart: Date = .distantPast
    private var lastProjectId: String?
    private var lastTaskId: String?
    private var lastLimitKey: String?
    private var remindedEntryId: String?
    private var lastHeartbeat: Date = .distantPast
    private var settingsLoadedAt: Date = .distantPast

    /// Settings change rarely; re-read them now and then rather than every poll.
    private static let settingsRefreshInterval: TimeInterval = 10 * 60
    private static let heartbeatInterval: TimeInterval = 60
    /// How long out of touch, with taps waiting, before saying so plainly —
    /// the desktop's `BACKLOG_WARNING_AFTER_MS`.
    static let backlogWarningAfter: TimeInterval = 5 * 60

    init(
        session: StoredSession,
        queueStore: PendingOpStore = FilePendingOpStore(url: AppFiles.pendingTimerOps),
        snapshots: SnapshotStore = FileSnapshotStore(),
        urlSession: URLSession = .shared
    ) {
        self.session = session
        self.client = APIClient(
            baseURL: session.serverURL, deviceToken: session.deviceToken, session: urlSession)
        self.queue = TimerQueue(store: queueStore, owner: session.owner)
        self.snapshots = snapshots
        queue.discardOtherOwners()
        restoreSnapshot()
        // Saved a moment before its start was named, the snapshot can hold
        // the local id of an entry the server already has.
        running = running.map(queue.resolve)
        pendingCount = queue.pending.count
    }

    // MARK: Derived state

    var isBlockedByAllowedApps: Bool { allowedApps == "desktop_only" }

    func project(id: String?) -> Project? {
        guard let id else { return nil }
        return projects.first { $0.id == id }
    }

    func label(for entry: LocalEntry) -> String {
        project(id: entry.projectId)?.name ?? "Your timer"
    }

    /// What Play starts when nothing is running: the Project and Task this
    /// phone last tracked, if that Project is still on the list. On the
    /// device routes a pause is a stop, so "resume" is starting that again,
    /// as the desktop's play button does.
    var resumeProject: Project? { project(id: lastProjectId) }

    /// A line for the top of the screen while offline, or nil.
    func connectionNotice(at now: Date = .now) -> String? {
        guard !isReachable else { return nil }
        guard pendingCount > 0 else {
            return "You're offline. Showing your time as it was last synced."
        }
        if let heard = lastHeardFromServer, now.timeIntervalSince(heard) >= Self.backlogWarningAfter {
            // Leads with the reassurance: "not synced" alone reads as "lost".
            return "Your tracked time hasn't been uploaded yet. Nothing is lost — it's saved on this phone and will upload once hiday can be reached. Check your connection."
        }
        return "You're offline. Your time is saved on this phone and will sync when you're back online."
    }

    // MARK: Refreshing

    /// Sends anything waiting, then reads everything the screen needs.
    /// Settings are re-read when stale or `forceSettings`.
    func refresh(forceSettings: Bool = false) async {
        let flushed = await flushQueue()
        if flushed.signedOut { return }

        if forceSettings || Date.now.timeIntervalSince(settingsLoadedAt) > Self.settingsRefreshInterval {
            await loadSettings()
        }
        // While taps are still waiting the server's picture is behind the
        // phone's; showing it would undo what the person just did.
        if flushed.settled {
            await refreshTimer()
        }
        await sendHeartbeatIfDue()
        isLoaded = true
        saveSnapshot()
    }

    private func flushQueue() async -> FlushResult {
        let result = await queue.flush(using: client)
        pendingCount = queue.pending.count

        if result.signedOut {
            // The queue is kept: these are the person's hours, and logging in
            // again sends them.
            signedOut(message: "You've been signed out. Your time tracked offline is kept and will sync when you log in again.")
            return result
        }
        if let named = running.flatMap({ result.named[$0.id] }) {
            running = LocalEntry(named)
        } else if let running {
            self.running = queue.resolve(running)
        }
        // Its start was refused, so it was never running anywhere.
        if let running, running.isLocal,
           result.refused.contains(where: { $0.op.kind == .start && $0.op.localEntryId == running.id }) {
            self.running = nil
            clock.projectStop(at: .now)
            updateReminders()
        }
        if !result.refused.isEmpty {
            reportRefused(result.refused)
        }
        if result.unreachable {
            isReachable = false
        } else if result.reachedServer {
            heardFromServer()
        }
        return result
    }

    private func reportRefused(_ refused: [RefusedOp]) {
        let messages = Array(Set(refused.map(\.message))).sorted()
        var text = "Some time tracked on this phone couldn't be saved: " + messages.joined(separator: " ")
        if refused.contains(where: { $0.op.kind == .stop }) {
            text += " Your timer may still be running. Check it on this screen or on the web."
        }
        errorMessage = text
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

            projects = projectsEnabled ? try await client.projects() : []

            if captureSettings.consent?.required == true {
                let disclosure = try await client.disclosure()
                disclosureText = disclosure.required ? disclosure.text : nil
            } else {
                disclosureText = nil
            }
            settingsLoadedAt = .now
            heardFromServer()
        } catch {
            handleBackground(error)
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
            handleBackground(error)
            return
        }
        let receivedAt = Date.now
        heardFromServer()
        serverOffset = current.now.timeIntervalSince(receivedAt)
        // Today in the organisation's zone, on the server's clock.
        let dayStart = DayBoundary.startOfDay(containing: current.now, in: organisationZone)
        async let totals = client.totals(from: dayStart, to: current.now)
        async let entries = client.entries(from: dayStart, to: current.now)

        var completed: CompletedTotals?
        do {
            completed = try await totals
        } catch {
            handleBackground(error)
        }
        // A tap made while these were in flight is newer than this answer.
        guard !queue.hasPending else { return }
        self.dayStart = dayStart
        apply(current, receivedAt: receivedAt, completed: completed)

        do {
            todayEntries = try await entries.sorted { $0.startedAt > $1.startedAt }
        } catch {
            handleBackground(error)
        }
    }

    private func apply(_ current: CurrentTimer, receivedAt: Date, completed: CompletedTotals?) {
        running = current.entry.map(LocalEntry.init)
        elsewhereRunning = current.entry == nil && current.elsewhere != nil

        var clock = self.clock
        if let completed {
            clock.completedSeconds = completed.workedSeconds
            clock.completedByProject = Dictionary(
                completed.projects.map { ($0.projectId, $0.seconds) },
                uniquingKeysWith: +)
        }
        clock.openSeconds = current.workedSeconds ?? 0
        clock.readAt = receivedAt
        clock.isTicking = current.entry != nil || current.elsewhere != nil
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
        guard let running else {
            if remindedEntryId != nil {
                TimerReminders.cancelAll()
                remindedEntryId = nil
            }
            return
        }
        // Same start, same reminders — an offline entry named by the server
        // keeps the ones it already has.
        let key = "\(running.startedAt.timeIntervalSince1970)"
        guard remindedEntryId != key else { return }
        remindedEntryId = key
        TimerReminders.schedule(startedAt: running.startedAt, label: label(for: running))
    }

    /// Keeps the Devices page showing this phone as active while it's open.
    private func sendHeartbeatIfDue() async {
        guard isReachable, Date.now.timeIntervalSince(lastHeartbeat) >= Self.heartbeatInterval else { return }
        do {
            try await client.heartbeat()
            lastHeartbeat = .now
        } catch {
            handleBackground(error)
        }
    }

    // MARK: Actions

    func tasks(for project: Project) async -> [ProjectTask] {
        do {
            let tasks = try await client.tasks(projectId: project.id).filter { $0.status == "open" }
            heardFromServer()
            return tasks
        } catch {
            if case .unreachable = error as? APIError {
                isReachable = false
                errorMessage = "Tasks can't be loaded offline. Start the project without a task, or try again when you're back online."
            } else {
                handleBackground(error)
                errorMessage = (error as? APIError)?.errorDescription
            }
            return []
        }
    }

    func start(project: Project?, task: ProjectTask?) async {
        await start(projectId: project?.id, taskId: task?.id)
    }

    /// Play with nothing running: the last Project and Task again, or a
    /// plain start when the organisation doesn't use Projects.
    func resume() async {
        if projectsEnabled {
            guard let project = resumeProject else { return }
            await start(projectId: project.id, taskId: lastTaskId)
        } else {
            await start(projectId: nil, taskId: nil)
        }
    }

    /// Records the start (and the stop of whatever was running) first, shows
    /// it, then sends it. Online it lands in a moment; offline it waits in
    /// the queue with the time it was pressed.
    private func start(projectId: String?, taskId: String?) async {
        let at = serverNow()
        let now = Date.now
        if let running {
            queue.recordStop(of: running, at: at)
            clock.projectStop(at: now)
        }
        running = queue.recordStart(projectId: projectId, taskId: taskId, at: at)
        elsewhereRunning = false
        clock.projectStart(projectId: projectId, at: now)
        lastProjectId = projectId
        lastTaskId = taskId
        afterTap()

        await BackgroundWork.run { await self.refresh() }
        // Asked once the tap is recorded and sent, so the system prompt never
        // delays the instant it records.
        if asksForNotificationPermission {
            await TimerReminders.requestPermission()
        }
    }

    func stop() async {
        guard let running else { return }
        queue.recordStop(of: running, at: serverNow())
        clock.projectStop(at: .now)
        self.running = nil
        afterTap()

        await BackgroundWork.run { await self.refresh() }
    }

    /// Tries to send what's waiting before logging out. Returns how many
    /// taps are still waiting; they stay on the phone for this person's
    /// next login.
    func flushBeforeSignOut() async -> Int {
        _ = await queue.flush(using: client)
        pendingCount = queue.pending.count
        return pendingCount
    }

    private func afterTap() {
        pendingCount = queue.pending.count
        updateReminders()
        saveSnapshot()
    }

    private func serverNow() -> Date {
        Date.now.addingTimeInterval(serverOffset)
    }

    // MARK: Offline snapshot

    private func saveSnapshot() {
        snapshots.save(OfflineSnapshot(
            owner: session.owner,
            savedAt: .now,
            projectsEnabled: projectsEnabled,
            projects: projects,
            allowedApps: allowedApps,
            timezone: organisationZone.identifier,
            webAppURL: webAppURL,
            disclosureText: disclosureText,
            dayStart: dayStart,
            clock: clock,
            todayEntries: todayEntries,
            running: running,
            elsewhereRunning: elsewhereRunning,
            lastHeardFromServer: lastHeardFromServer,
            lastProjectId: lastProjectId,
            lastTaskId: lastTaskId))
    }

    /// Shows the last known screen straight away, before any request — and
    /// as the whole picture when there's no signal.
    private func restoreSnapshot() {
        guard let snapshot = snapshots.load(), snapshot.owner == session.owner else { return }
        projectsEnabled = snapshot.projectsEnabled
        projects = snapshot.projects
        allowedApps = snapshot.allowedApps
        if let zone = snapshot.timezone.flatMap(TimeZone.init(identifier:)) {
            organisationZone = zone
        }
        webAppURL = snapshot.webAppURL
        disclosureText = snapshot.disclosureText
        running = snapshot.running
        elsewhereRunning = snapshot.elsewhereRunning
        lastHeardFromServer = snapshot.lastHeardFromServer
        lastProjectId = snapshot.lastProjectId
        lastTaskId = snapshot.lastTaskId

        // Yesterday's figures on a new morning would be worse than none.
        let today = DayBoundary.startOfDay(containing: serverNow(), in: organisationZone)
        dayStart = snapshot.dayStart
        clock = snapshot.clock
        todayEntries = snapshot.todayEntries
        if today > snapshot.dayStart {
            clock.startNewDay(at: today, runningSince: running?.startedAt)
            todayEntries = []
            dayStart = today
        }
        isLoaded = true
        updateReminders()
    }

    // MARK: Errors and reachability

    private func heardFromServer() {
        isReachable = true
        lastHeardFromServer = .now
    }

    /// A background request failed. It never raises an alert (it repeats
    /// every 15 seconds); a signed-out answer still signs out.
    private func handleBackground(_ error: Error) {
        switch error as? APIError {
        case .signedOut(let message):
            signedOut(message: queue.hasPending
                ? message + " Your time tracked offline is kept and will sync when you log in again."
                : message)
        case .unreachable:
            isReachable = false
        default:
            break
        }
    }

    private func signedOut(message: String) {
        TimerReminders.cancelAll()
        onSignedOut?(message)
    }
}
