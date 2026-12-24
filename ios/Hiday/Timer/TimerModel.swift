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
    /// Admins can delete the account, on the web; see `TimerScreen`.
    private(set) var isAdmin = false
    /// The organisation records where a phone starts and stops (ADR-0042).
    private(set) var locationTracking = false
    private(set) var jobSites: [JobSite] = []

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
    private let locator: Locating
    /// The widget, the Lock Screen and the Dynamic Island.
    private let surfaces: TimerSurfacing
    /// What they last showed, so they're only redrawn for a real change.
    private var shownGlance: TimerGlance?
    /// The job site reminders last handed to iOS, so they're only replaced
    /// when something changed.
    private var plannedSiteReminders: [PlannedSiteReminder] = []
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
    /// How long a tap waits for its location before it goes without one.
    /// Short: the tap itself is already on screen and saved, but a stop
    /// that sits unsent is a stop the server doesn't know about yet.
    static let locationWait: TimeInterval = 6

    init(
        session: StoredSession,
        queueStore: PendingOpStore = FilePendingOpStore(url: AppFiles.pendingTimerOps),
        snapshots: SnapshotStore = FileSnapshotStore(),
        load: @escaping APIClient.Load = APIClient.overNetwork,
        locator: Locating? = nil,
        surfaces: TimerSurfacing? = nil
    ) {
        self.session = session
        self.locator = locator ?? PhoneLocator()
        self.surfaces = surfaces ?? LiveSurfaces(organisationName: session.organisationName)
        self.client = APIClient(
            baseURL: session.serverURL, deviceToken: session.deviceToken, load: load)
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

    /// Whether Play can start a timer without the person choosing anything:
    /// the same rule as the screen's Play button, for the widget's too.
    var canResume: Bool {
        !isBlockedByAllowedApps && (!projectsEnabled || resumeProject != nil)
    }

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
            isAdmin = captureSettings.isAdmin == true
            locationTracking = captureSettings.locationTracking == true
            if locationTracking {
                locator.requestPermission()
                jobSites = (try? await client.jobSites()) ?? jobSites
                // Arrival reminders are notifications; without permission
                // to show those, a job site would never say anything.
                if !jobSites.isEmpty && asksForNotificationPermission {
                    await TimerReminders.requestPermission()
                }
            } else {
                jobSites = []
            }
            updateSiteReminders()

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
        updateSiteReminders()
    }

    private func showLimitIfNew(_ limit: LimitReached?) {
        guard let limit else {
            lastLimitKey = nil
            return
        }
        let key = "\(limit.kind):\(limit.limitHours)"
        guard key != lastLimitKey else { return }
        lastLimitKey = key
        // The desktop's wording (desktop/src/renderer/renderer.ts).
        let allowed = DurationFormat.paddedClock(limit.limitHours * 3600)
        let weekly = limit.kind == "weekly"
        let period = weekly ? "this week" : "today"
        let resets = weekly ? "when the week resets" : "tomorrow"
        limitMessage = "You have tracked the \(allowed) your organisation allows \(period), so your timer was stopped. The time you tracked is saved. You can track again \(resets)."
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
    ///
    /// - Parameter refreshAfter: false from a Lock Screen or widget button,
    ///   which iOS gives only a short time: the tap is sent, and the rest
    ///   of the screen is read the next time the app opens.
    func resume(refreshAfter: Bool = true) async {
        guard canResume else { return }
        if projectsEnabled {
            guard let project = resumeProject else { return }
            await start(projectId: project.id, taskId: lastTaskId, refreshAfter: refreshAfter)
        } else {
            await start(projectId: nil, taskId: nil, refreshAfter: refreshAfter)
        }
    }

    /// Records the start (and the stop of whatever was running) first, shows
    /// it, then sends it. Online it lands in a moment; offline it waits in
    /// the queue with the time it was pressed.
    private func start(projectId: String?, taskId: String?, refreshAfter: Bool = true) async {
        let at = serverNow()
        let now = Date.now
        let hold = locationHold()
        if let running {
            queue.recordStop(of: running, at: at, awaitingLocationFor: hold)
            clock.projectStop(at: now)
        }
        running = queue.recordStart(
            projectId: projectId, taskId: taskId, at: at, awaitingLocationFor: hold)
        elsewhereRunning = false
        clock.projectStart(projectId: projectId, at: now)
        lastProjectId = projectId
        lastTaskId = taskId
        afterTap()

        await send(heldFor: hold, tappedAt: at, refreshAfter: refreshAfter)
        // Asked once the tap is recorded and sent, so the system prompt never
        // delays the instant it records. Never from a Lock Screen button.
        if asksForNotificationPermission && refreshAfter {
            await TimerReminders.requestPermission()
        }
    }

    func stop(refreshAfter: Bool = true) async {
        guard let running else { return }
        let at = serverNow()
        let hold = locationHold()
        queue.recordStop(of: running, at: at, awaitingLocationFor: hold)
        clock.projectStop(at: .now)
        self.running = nil
        afterTap()

        await send(heldFor: hold, tappedAt: at, refreshAfter: refreshAfter)
    }

    /// Sends the tap just recorded — after its location, if one is being
    /// taken — and then re-reads the screen, unless `refreshAfter` is false.
    private func send(heldFor hold: TimeInterval?, tappedAt at: Date, refreshAfter: Bool) async {
        await BackgroundWork.run {
            if hold != nil { await self.locateTap(at: at) }
            if refreshAfter {
                await self.refresh()
            } else {
                _ = await self.flushQueue()
                self.saveSnapshot()
            }
        }
    }

    // MARK: Location (ADR-0042)

    /// How long the tap being recorded should wait for its location, or nil
    /// when none will be taken: the organisation doesn't record it, or the
    /// person hasn't let hiday use location.
    private func locationHold() -> TimeInterval? {
        locationTracking && locator.isAuthorized ? Self.locationWait : nil
    }

    /// Takes one fix for the tap made at `at` and lets it go — with the fix,
    /// or without one if none came in time.
    private func locateTap(at: Date) async {
        let fix = await locator.currentFix(timeout: Self.locationWait - 1)
        queue.settleLocation(fix, forTapAt: at)
    }

    /// Arrival reminders while nothing runs here, departure reminders while
    /// something does — re-planned after every change.
    private func updateSiteReminders() {
        let plan = locationTracking && locator.isAuthorized
            ? JobSiteReminderPlan.make(sites: jobSites, timerRunning: running != nil, near: locator.lastFix)
            : []
        guard plan != plannedSiteReminders else { return }
        plannedSiteReminders = plan
        JobSiteReminders.replace(with: plan)
    }

    /// Whether to tell the person their location is recorded, and how.
    var locationNotice: String? {
        guard locationTracking else { return nil }
        if locator.isDenied {
            return "Your organisation records where you start and stop the timer, but location is off for hiday. You can turn it on in the iPhone's Settings."
        }
        return "Your organisation records where you are when you start or stop the timer — never in between."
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
        updateSiteReminders()
        saveSnapshot()
    }

    private func serverNow() -> Date {
        Date.now.addingTimeInterval(serverOffset)
    }

    // MARK: Widget and Lock Screen

    /// What the widget and the Lock Screen should show now.
    var glance: TimerGlance {
        let now = Date.now
        let state: TimerGlance.State = running != nil ? .running : elsewhereRunning ? .elsewhere : .idle
        return TimerGlance(
            state: state,
            label: running.map { projectsEnabled ? label(for: $0) : "Tracking" },
            colour: running.flatMap { project(id: $0.projectId)?.colour },
            runningSince: running?.startedAt,
            todaySeconds: clock.todaySeconds(at: now),
            todayAsOf: now,
            todayTicking: clock.isTicking,
            dayEndsAt: dayEnd(),
            resumeLabel: canResume && projectsEnabled ? resumeProject?.name : nil,
            canResume: canResume)
    }

    /// Redraws the widget and the Lock Screen if what they show changed —
    /// or regardless, with `force`, when the app comes on screen (the only
    /// time iOS lets it start a Live Activity).
    func showGlance(force: Bool = false) {
        let glance = glance
        if !force, let shownGlance, !glance.differsMeaningfully(from: shownGlance) { return }
        shownGlance = glance
        surfaces.show(glance)
    }

    /// When today ends in the organisation's zone. 36 hours on from the
    /// start of today always lands in tomorrow, even across a clock change.
    private func dayEnd() -> Date {
        let today = dayStart == .distantPast
            ? DayBoundary.startOfDay(containing: serverNow(), in: organisationZone)
            : dayStart
        return DayBoundary.startOfDay(containing: today.addingTimeInterval(36 * 3600), in: organisationZone)
    }

    // MARK: Offline snapshot

    private func saveSnapshot() {
        defer { showGlance() }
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
            lastTaskId: lastTaskId,
            locationTracking: locationTracking,
            jobSites: jobSites,
            isAdmin: isAdmin))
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
        isAdmin = snapshot.isAdmin == true
        disclosureText = snapshot.disclosureText
        running = snapshot.running
        elsewhereRunning = snapshot.elsewhereRunning
        lastHeardFromServer = snapshot.lastHeardFromServer
        lastProjectId = snapshot.lastProjectId
        lastTaskId = snapshot.lastTaskId
        locationTracking = snapshot.locationTracking ?? false
        jobSites = snapshot.jobSites ?? []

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
        updateSiteReminders()
        showGlance()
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
        JobSiteReminders.cancelAll()
        surfaces.clear()
        shownGlance = nil
        onSignedOut?(message)
    }
}
