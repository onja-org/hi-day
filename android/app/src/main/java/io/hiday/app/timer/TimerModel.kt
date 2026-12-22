package io.hiday.app.timer

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.hiday.app.glance.NoSurfaces
import io.hiday.app.glance.TimerGlance
import io.hiday.app.glance.TimerSurfaces
import io.hiday.app.location.Locating
import io.hiday.app.location.NoLocator
import io.hiday.app.net.ApiClient
import io.hiday.app.net.ApiError
import io.hiday.app.net.CompletedTotals
import io.hiday.app.net.CurrentTimer
import io.hiday.app.net.LimitReached
import io.hiday.app.net.Load
import io.hiday.app.net.Project
import io.hiday.app.net.ProjectTask
import io.hiday.app.net.TimesheetEntry
import io.hiday.app.offline.FlushResult
import io.hiday.app.offline.LocalEntry
import io.hiday.app.offline.OfflineSnapshot
import io.hiday.app.offline.PendingOp
import io.hiday.app.offline.PendingOpStore
import io.hiday.app.offline.RefusedOp
import io.hiday.app.offline.SnapshotStore
import io.hiday.app.offline.TimerQueue
import io.hiday.app.storage.StoredSession
import io.hiday.app.support.DayBoundary
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import java.time.Duration
import java.time.Instant
import java.time.ZoneId

/// The signed-in screen's state: Projects, the running timer, today's time.
///
/// The server is the authority on the timer (ADR-0006). A tap is recorded in
/// the offline queue first (`TimerQueue`), shown at once, and then sent;
/// whatever the server answers replaces what the phone guessed. With no
/// signal the screen runs from the last answer it had (`OfflineSnapshot`)
/// plus the taps still waiting, and nothing is lost: the queue replays them
/// with their real times when the server is back (ADR-0025, ADR-0041).
///
/// Used from the main thread only.
class TimerModel(
    val session: StoredSession,
    queueStore: PendingOpStore,
    private val snapshots: SnapshotStore,
    load: Load = ApiClient.overNetwork,
    private val reminders: TimerReminders = NoReminders,
    private val backgroundSync: BackgroundSync = NoBackgroundSync,
    private val surfaces: TimerSurfaces = NoSurfaces,
    private val locator: Locating = NoLocator,
) {
    var isLoaded by mutableStateOf(false)
        private set
    var projectsEnabled by mutableStateOf(true)
        private set
    var projects by mutableStateOf<List<Project>>(emptyList())
        private set
    var clock by mutableStateOf(TimerClock())
        private set
    var todayEntries by mutableStateOf<List<TimesheetEntry>>(emptyList())
        private set
    var allowedApps by mutableStateOf("all")
        private set
    var disclosureText by mutableStateOf<String?>(null)
        private set
    var webAppUrl by mutableStateOf<String?>(null)
        private set

    /// The organisation records where each start and stop happened (ADR-0042).
    var locationTracking by mutableStateOf(false)
        private set

    /// This phone's running entry: the server's, or one started offline.
    var running by mutableStateOf<LocalEntry?>(null)
        private set

    /// A timer on the web or another device, when this phone has none.
    var elsewhereRunning by mutableStateOf(false)
        private set

    /// Whether the last request reached the server.
    var isReachable by mutableStateOf(true)
        private set
    var lastHeardFromServer by mutableStateOf<Instant?>(null)
        private set

    /// Taps waiting to reach the server.
    var pendingCount by mutableIntStateOf(0)
        private set

    /// Shown in a dialog, then cleared.
    var errorMessage by mutableStateOf<String?>(null)

    /// The organisation's daily or weekly limit stopped the timer.
    var limitMessage by mutableStateOf<String?>(null)

    /// Called when the server no longer accepts this phone's token.
    var onSignedOut: ((String) -> Unit)? = null

    private val client = ApiClient(session.serverUrl, session.deviceToken, load)
    private val queue = TimerQueue(queueStore, session.owner)
    private var organisationZone: ZoneId = ZoneId.systemDefault()

    /// The server's clock minus the phone's, from the last `/current`.
    private var serverOffset: Duration = Duration.ZERO
    private var dayStart: Instant = Instant.MIN
    private var lastProjectId by mutableStateOf<String?>(null)
    /// The Task Play picks back up with `lastProjectId`; the timer card
    /// shows it.
    var lastTaskId: String? = null
        private set

    /// That Task's name, as it was picked, so the card can name it offline
    /// and before the server's list of today's entries has it.
    var lastTaskName by mutableStateOf<String?>(null)
        private set
    private var lastLimitKey: String? = null
    private var remindedKey: String? = null
    private var lastHeartbeat: Instant = Instant.MIN
    private var settingsLoadedAt: Instant = Instant.MIN
    private var shownGlance: TimerGlance? = null

    companion object {
        /// Settings change rarely; re-read them now and then rather than every poll.
        val SETTINGS_REFRESH_INTERVAL: Duration = Duration.ofMinutes(10)
        val HEARTBEAT_INTERVAL: Duration = Duration.ofSeconds(60)

        /// How long out of touch, with taps waiting, before saying so
        /// plainly: the desktop's `BACKLOG_WARNING_AFTER_MS`.
        val BACKLOG_WARNING_AFTER: Duration = Duration.ofMinutes(5)

        /// How long a tap waits for its location before it goes without one.
        val LOCATION_WAIT: Duration = Duration.ofSeconds(6)
    }

    init {
        queue.discardOtherOwners()
        restoreSnapshot()
        // Saved a moment before its start was named, the snapshot can hold
        // the local id of an entry the server already has.
        running = running?.let(queue::resolve)
        pendingCount = queue.pending.size
    }

    // Derived state

    val isBlockedByAllowedApps: Boolean get() = allowedApps == "desktop_only"

    fun project(id: String?): Project? = id?.let { wanted -> projects.firstOrNull { it.id == wanted } }

    fun label(entry: LocalEntry): String = project(entry.projectId)?.name ?: "Your timer"

    /// What Play starts when nothing is running: the Project and Task this
    /// phone last tracked, if that Project is still on the list. On the
    /// device routes a pause is a stop, so "resume" is starting that again,
    /// as the desktop's play button does.
    val resumeProject: Project? get() = project(lastProjectId)

    /// Whether Play can start a timer without the person choosing anything.
    val canResume: Boolean get() = !isBlockedByAllowedApps && (!projectsEnabled || resumeProject != null)

    /// A line for the top of the screen while offline, or null.
    fun connectionNotice(now: Instant = Instant.now()): String? {
        if (isReachable) return null
        if (pendingCount == 0) return "You're offline. Showing your time as it was last synced."
        val heard = lastHeardFromServer
        if (heard != null && Duration.between(heard, now) >= BACKLOG_WARNING_AFTER) {
            // Leads with the reassurance: "not synced" alone reads as "lost".
            return "Your tracked time hasn't been uploaded yet. Nothing is lost: it's saved on this phone and will upload once Hi Day can be reached. Check your connection."
        }
        return "You're offline. Your time is saved on this phone and will sync when you're back online."
    }

    // Refreshing

    /// Sends anything waiting, then reads everything the screen needs.
    /// Settings are re-read when stale or `forceSettings`.
    suspend fun refresh(forceSettings: Boolean = false) {
        val flushed = flushQueue()
        if (flushed.signedOut) return

        if (forceSettings || Duration.between(settingsLoadedAt, Instant.now()) > SETTINGS_REFRESH_INTERVAL) {
            loadSettings()
        }
        // While taps are still waiting the server's picture is behind the
        // phone's; showing it would undo what the person just did.
        if (flushed.settled) refreshTimer()
        sendHeartbeatIfDue()
        isLoaded = true
        saveSnapshot()
    }

    /// Sends what's waiting without re-reading the screen: for the
    /// background sync, which may run with the app closed.
    suspend fun sync(): Boolean {
        val result = flushQueue()
        saveSnapshot()
        return result.settled || result.signedOut
    }

    private suspend fun flushQueue(): FlushResult {
        val result = queue.flush(client)
        pendingCount = queue.pending.size

        if (result.signedOut) {
            // The queue is kept: these are the person's hours, and logging
            // in again sends them.
            signedOut("You've been signed out. Your time tracked offline is kept and will sync when you log in again.")
            return result
        }
        val current = running
        val named = current?.let { result.named[it.id] }
        if (named != null) {
            running = LocalEntry(named)
        } else if (current != null) {
            running = queue.resolve(current)
        }
        // Its start was refused, so it was never running anywhere.
        val stillRunning = running
        if (stillRunning != null && stillRunning.isLocal &&
            result.refused.any { it.op.kind == PendingOp.Kind.START && it.op.localEntryId == stillRunning.id }
        ) {
            running = null
            clock = clock.projectStop(Instant.now())
            updateReminders()
        }
        if (result.refused.isNotEmpty()) reportRefused(result.refused)
        if (result.unreachable) {
            isReachable = false
        } else if (result.reachedServer) {
            heardFromServer()
        }
        if (queue.hasPending) backgroundSync.schedule()
        return result
    }

    private fun reportRefused(refused: List<RefusedOp>) {
        val messages = refused.map { it.message }.toSortedSet()
        var text = "Some time tracked on this phone couldn't be saved: " + messages.joinToString(" ")
        if (refused.any { it.op.kind == PendingOp.Kind.STOP }) {
            text += " Your timer may still be running. Check it on this screen or on the web."
        }
        errorMessage = text
    }

    private suspend fun loadSettings() {
        try {
            coroutineScope {
                val setting = async { client.projectsSetting() }
                val policy = async { client.idlePolicy() }
                val capture = async { client.captureSettings() }
                val projectsSetting = setting.await()
                val idlePolicy = policy.await()
                val captureSettings = capture.await()

                projectsEnabled = projectsSetting.projectsEnabled
                idlePolicy.timezone?.let { runCatching { ZoneId.of(it) }.getOrNull() }?.let { organisationZone = it }
                allowedApps = captureSettings.allowedApps ?: "all"
                webAppUrl = captureSettings.webAppUrl
                locationTracking = captureSettings.locationTracking == true

                projects = if (projectsEnabled) client.projects() else emptyList()

                disclosureText = if (captureSettings.consent?.required == true) {
                    val disclosure = client.disclosure()
                    if (disclosure.required) disclosure.text else null
                } else {
                    null
                }
            }
            settingsLoadedAt = Instant.now()
            heardFromServer()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            handleBackground(error)
        }
    }

    /// Re-reads the timer. A background read never shows an error: it
    /// repeats every 15 seconds, and a failing one would show it on every
    /// poll. The running entry is applied even if the totals can't be read.
    private suspend fun refreshTimer() {
        val current = try {
            client.current()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            handleBackground(error)
            return
        }
        val receivedAt = Instant.now()
        heardFromServer()
        serverOffset = Duration.between(receivedAt, current.now)
        // Today in the organisation's zone, on the server's clock.
        val today = DayBoundary.startOfDay(current.now, organisationZone)

        coroutineScope {
            val totals = async { runCatching { client.totals(today, current.now) } }
            val entries = async { runCatching { client.entries(today, current.now) } }

            val completed = totals.await().onFailure { handleBackground(it) }.getOrNull()
            // A tap made while these were in flight is newer than this answer.
            if (queue.hasPending) {
                entries.cancel()
                return@coroutineScope
            }
            dayStart = today
            apply(current, receivedAt, completed)

            entries.await()
                .onSuccess { list -> todayEntries = list.sortedByDescending { it.startedAt } }
                .onFailure { handleBackground(it) }
        }
    }

    private fun apply(current: CurrentTimer, receivedAt: Instant, completed: CompletedTotals?) {
        running = current.entry?.let(::LocalEntry)
        elsewhereRunning = current.entry == null && current.elsewhere != null

        var next = clock
        if (completed != null) {
            next = next.copy(
                completedSeconds = completed.workedSeconds,
                completedByProject = completed.projects
                    .groupBy { TimerClock.projectKey(it.projectId) }
                    .mapValues { (_, rows) -> rows.sumOf { it.seconds } },
            )
        }
        clock = next.copy(
            openSeconds = current.workedSeconds ?: 0.0,
            readAt = receivedAt,
            isTicking = current.entry != null || current.elsewhere != null,
            hasRunningEntry = current.entry != null,
            runningProjectId = current.entry?.projectId,
        )

        showLimitIfNew(current.limitReached)
        updateReminders()
    }

    private fun showLimitIfNew(limit: LimitReached?) {
        if (limit == null) {
            lastLimitKey = null
            return
        }
        val key = "${limit.kind}:${limit.limitHours}"
        if (key == lastLimitKey) return
        lastLimitKey = key
        val hours = if (limit.limitHours % 1.0 == 0.0) limit.limitHours.toLong().toString()
        else "%.1f".format(limit.limitHours)
        val period = if (limit.kind == "weekly") "weekly" else "daily"
        limitMessage = "Your timer was stopped because you reached your organisation's $period limit of $hours hours."
    }

    private fun updateReminders() {
        val entry = running
        if (entry == null) {
            if (remindedKey != null) {
                reminders.cancelAll()
                remindedKey = null
            }
            return
        }
        // Same start, same reminders: an offline entry named by the server
        // keeps the ones it already has.
        val key = entry.startedAt.toEpochMilli().toString()
        if (remindedKey == key) return
        remindedKey = key
        reminders.schedule(onPhoneClock(entry.startedAt), label(entry))
    }

    /// Keeps the Devices page showing this phone as active while it's open.
    private suspend fun sendHeartbeatIfDue() {
        if (!isReachable || Duration.between(lastHeartbeat, Instant.now()) < HEARTBEAT_INTERVAL) return
        try {
            client.heartbeat()
            lastHeartbeat = Instant.now()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            handleBackground(error)
        }
    }

    // Actions

    suspend fun tasks(project: Project): List<ProjectTask> = try {
        client.tasks(project.id).filter { it.status == "open" }.also { heardFromServer() }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (error: Exception) {
        if (error is ApiError.Unreachable) {
            isReachable = false
            errorMessage = "Tasks can't be loaded offline. Start the project without a task, or try again when you're back online."
        } else {
            handleBackground(error)
            errorMessage = error.message
        }
        emptyList()
    }

    suspend fun start(project: Project?, task: ProjectTask?) = start(project?.id, task?.id, task?.name)

    /// Play with nothing running: the last Project and Task again, or a
    /// plain start when the organisation doesn't use Projects.
    ///
    /// `refreshAfter` is false from a notification button: the tap is sent,
    /// and the rest of the screen is read the next time the app opens.
    suspend fun resume(refreshAfter: Boolean = true) {
        if (!canResume) return
        if (projectsEnabled) {
            val project = resumeProject ?: return
            start(project.id, lastTaskId, lastTaskName, refreshAfter)
        } else {
            start(null, null, null, refreshAfter)
        }
    }

    /// Records the start (and the stop of whatever was running) first, shows
    /// it, then sends it. Online it lands in a moment; offline it waits in
    /// the queue with the time it was pressed.
    private suspend fun start(projectId: String?, taskId: String?, taskName: String?, refreshAfter: Boolean = true) {
        val at = serverNow()
        val now = Instant.now()
        val hold = locationHold()
        running?.let { current ->
            queue.recordStop(current, at, hold)
            clock = clock.projectStop(now)
        }
        running = queue.recordStart(projectId, taskId, at, hold)
        elsewhereRunning = false
        clock = clock.projectStart(projectId, now)
        lastProjectId = projectId
        lastTaskId = taskId
        lastTaskName = taskName
        afterTap()
        send(refreshAfter, hold, at)
    }

    suspend fun stop(refreshAfter: Boolean = true) {
        val current = running ?: return
        val at = serverNow()
        val hold = locationHold()
        queue.recordStop(current, at, hold)
        clock = clock.projectStop(Instant.now())
        running = null
        afterTap()
        send(refreshAfter, hold, at)
    }

    /// Sends the tap just recorded, after its location if one is being
    /// taken, then re-reads the screen unless `refreshAfter` is false.
    private suspend fun send(refreshAfter: Boolean, hold: Duration?, tappedAt: Instant) {
        if (hold != null) locateTap(tappedAt)
        if (refreshAfter) {
            refresh()
        } else {
            flushQueue()
            saveSnapshot()
        }
    }

    // Location (ADR-0042)

    /// How long the tap being recorded should wait for its location, or
    /// null when none will be taken: the organisation doesn't record it, the
    /// person hasn't allowed it, or hiday isn't on screen.
    private fun locationHold(): Duration? = if (locationTracking && locator.canLocateNow) LOCATION_WAIT else null

    /// Takes one fix for the tap made at `at` and lets it go: with the fix,
    /// or without one if none came in time.
    private suspend fun locateTap(at: Instant) {
        val fix = locator.currentFix(LOCATION_WAIT.minusSeconds(1))
        queue.settleLocation(fix, at)
    }

    /// Whether to tell the person their location is recorded, and how.
    val locationNotice: String?
        get() = when {
            !locationTracking -> null
            locator.isDenied ->
                "Your organisation records where you start and stop the timer, but location is off for Hi Day. You can turn it on in the phone's Settings."
            else -> "Your organisation records where you are when you start or stop the timer in Hi Day, never in between."
        }

    /// Whether the screen should ask for location: the organisation records
    /// it and the person hasn't answered yet.
    val wantsLocationPermission: Boolean get() = locationTracking && !locator.isAuthorized && !locator.isDenied

    /// Tries to send what's waiting before logging out. Returns how many
    /// taps are still waiting; they stay on the phone for this person's
    /// next login.
    suspend fun flushBeforeSignOut(): Int {
        queue.flush(client)
        pendingCount = queue.pending.size
        return pendingCount
    }

    private fun afterTap() {
        pendingCount = queue.pending.size
        // Before sending, not only after: a tap from a notification button
        // runs in a process Android may end mid-send, and the background
        // sync then sends it instead of it waiting for the app to open.
        backgroundSync.schedule()
        updateReminders()
        saveSnapshot()
    }

    private fun serverNow(): Instant = Instant.now().plus(serverOffset)

    /// A server time on the phone's clock, which Android's chronometers and
    /// alarms count by.
    private fun onPhoneClock(at: Instant): Instant = at.minus(serverOffset)

    // Notification and widget

    /// What the ongoing notification and the widget should show now.
    val glance: TimerGlance
        get() {
            val now = Instant.now()
            val entry = running
            return TimerGlance(
                state = when {
                    entry != null -> TimerGlance.State.RUNNING
                    elsewhereRunning -> TimerGlance.State.ELSEWHERE
                    else -> TimerGlance.State.IDLE
                },
                label = entry?.let { if (projectsEnabled) label(it) else "Tracking" },
                colour = entry?.let { project(it.projectId)?.colour },
                runningSince = entry?.let { onPhoneClock(it.startedAt) },
                todaySeconds = clock.todaySeconds(now),
                todayAsOf = now,
                todayTicking = clock.isTicking,
                dayEndsAt = onPhoneClock(dayEnd()),
                resumeLabel = if (canResume && projectsEnabled) resumeProject?.name else null,
                canResume = canResume,
            )
        }

    /// Redraws the notification and the widget if what they show changed,
    /// or regardless with `force` (notifications were just allowed).
    fun showGlance(force: Boolean = false) {
        val next = glance
        val shown = shownGlance
        if (!force && shown != null && !next.differsMeaningfully(shown)) return
        shownGlance = next
        surfaces.show(next)
    }

    /// When today ends in the organisation's zone. 36 hours on from the
    /// start of today always lands in tomorrow, even across a clock change.
    private fun dayEnd(): Instant {
        // Before the first read of the timer the day is unknown (a snapshot
        // saved then holds the epoch): take it from the clock.
        val today = if (!dayStart.isAfter(Instant.EPOCH)) DayBoundary.startOfDay(serverNow(), organisationZone) else dayStart
        return DayBoundary.startOfDay(today.plus(Duration.ofHours(36)), organisationZone)
    }

    // Offline snapshot

    private fun saveSnapshot() {
        snapshots.save(
            OfflineSnapshot(
                owner = session.owner,
                savedAt = Instant.now(),
                projectsEnabled = projectsEnabled,
                projects = projects,
                allowedApps = allowedApps,
                timezone = organisationZone.id,
                webAppUrl = webAppUrl,
                disclosureText = disclosureText,
                dayStart = if (dayStart == Instant.MIN) Instant.EPOCH else dayStart,
                clock = clock,
                todayEntries = todayEntries,
                running = running,
                elsewhereRunning = elsewhereRunning,
                lastHeardFromServer = lastHeardFromServer,
                lastProjectId = lastProjectId,
                lastTaskId = lastTaskId,
                lastTaskName = lastTaskName,
                locationTracking = locationTracking,
            ),
        )
        showGlance()
    }

    /// Shows the last known screen straight away, before any request, and
    /// as the whole picture when there's no signal.
    private fun restoreSnapshot() {
        val snapshot = snapshots.load()?.takeIf { it.owner == session.owner } ?: return
        projectsEnabled = snapshot.projectsEnabled
        projects = snapshot.projects
        allowedApps = snapshot.allowedApps
        snapshot.timezone?.let { runCatching { ZoneId.of(it) }.getOrNull() }?.let { organisationZone = it }
        webAppUrl = snapshot.webAppUrl
        disclosureText = snapshot.disclosureText
        running = snapshot.running
        elsewhereRunning = snapshot.elsewhereRunning
        lastHeardFromServer = snapshot.lastHeardFromServer
        lastProjectId = snapshot.lastProjectId
        lastTaskId = snapshot.lastTaskId
        lastTaskName = snapshot.lastTaskName
        locationTracking = snapshot.locationTracking ?: false

        // Yesterday's figures on a new morning would be worse than none.
        val today = DayBoundary.startOfDay(serverNow(), organisationZone)
        dayStart = snapshot.dayStart
        clock = snapshot.clock
        todayEntries = snapshot.todayEntries
        if (today.isAfter(snapshot.dayStart)) {
            clock = clock.startNewDay(today, running?.startedAt)
            todayEntries = emptyList()
            dayStart = today
        }
        isLoaded = true
        updateReminders()
        showGlance()
    }

    // Errors and reachability

    private fun heardFromServer() {
        isReachable = true
        lastHeardFromServer = Instant.now()
    }

    /// A background request failed. It never shows an error (it repeats
    /// every 15 seconds); a signed-out answer still signs out.
    private fun handleBackground(error: Throwable) {
        when (error) {
            is ApiError.SignedOut -> signedOut(
                if (queue.hasPending) error.text + " Your time tracked offline is kept and will sync when you log in again."
                else error.text,
            )
            is ApiError.Unreachable -> isReachable = false
            else -> Unit
        }
    }

    private fun signedOut(message: String) {
        reminders.cancelAll()
        remindedKey = null
        surfaces.clear()
        shownGlance = null
        onSignedOut?.invoke(message)
    }
}
