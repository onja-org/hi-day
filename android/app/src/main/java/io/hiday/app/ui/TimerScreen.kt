package io.hiday.app.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import io.hiday.app.AppModel
import io.hiday.app.R
import io.hiday.app.glance.TimerWidget
import io.hiday.app.location.PhoneLocator
import io.hiday.app.net.Project
import io.hiday.app.net.ProjectTask
import io.hiday.app.net.TimesheetEntry
import io.hiday.app.support.DurationFormat
import io.hiday.app.timer.TimerModel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlin.math.min

/// How often the open screen re-reads the timer, as the desktop does.
private const val POLL_INTERVAL_MILLIS = 15_000L

/// How long "Synced just now" stays true, as on the desktop's status bar.
private val SYNC_FRESH: Duration = Duration.ofMinutes(1)

/// The signed-in screen, laid out as the desktop app's full window: a Sun
/// title bar, the Ink timer card, a project search, the project list, and
/// a status bar along the bottom.
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TimerScreen(app: AppModel, model: TimerModel) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var pickingTaskFor by remember { mutableStateOf<Project?>(null) }
    var unsyncedAtLogout by remember { mutableIntStateOf(0) }
    var refreshing by remember { mutableStateOf(false) }
    var search by remember { mutableStateOf("") }

    // Asked once the first tap is recorded and sent, so the system prompt
    // never delays the instant it records. Without it the "still running"
    // reminders, nor the running timer's notification, can be shown.
    val notificationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) model.showGlance(force = true)
    }
    fun askForNotificationsOnce() {
        if (Build.VERSION.SDK_INT < 33) return
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        ) return
        val prefs = context.getSharedPreferences("hiday-ui", Context.MODE_PRIVATE)
        if (prefs.getBoolean("asked-notifications", false)) return
        prefs.edit().putBoolean("asked-notifications", true).apply()
        notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    // Location is asked for as soon as the screen knows the organisation
    // records it, next to the notice saying so (ADR-0042). Asked once;
    // after that the notice points to Settings. `permissionsChanged` makes
    // the notice re-read the answer, including one given in Settings.
    var permissionsChanged by remember { mutableIntStateOf(0) }
    val locationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        PhoneLocator.markAsked(context)
        permissionsChanged += 1
    }
    LaunchedEffect(model.locationTracking) {
        if (model.wantsLocationPermission && !PhoneLocator.wasAsked(context)) {
            locationPermission.launch(
                arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
            )
        }
    }
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { permissionsChanged += 1 }
    }
    // Read through `permissionsChanged`, so an answer is shown at once.
    val locationNotice = permissionsChanged.let { model.locationNotice }

    fun start(project: Project?, task: ProjectTask?) {
        scope.launch {
            model.start(project, task)
            askForNotificationsOnce()
        }
    }

    fun tapped(project: Project) {
        val running = model.running
        when {
            running != null && running.projectId == project.id -> scope.launch { model.stop() }
            (project.taskCount ?: 0) > 0 -> pickingTaskFor = project
            else -> start(project, null)
        }
    }

    // One toggle, as on the desktop: Stop while running, otherwise Play,
    // which picks the last Project back up. There is no separate pause:
    // on the device routes a pause ends the entry, exactly like a stop.
    fun toggle() {
        scope.launch {
            if (model.running != null) {
                model.stop()
            } else {
                model.resume()
                askForNotificationsOnce()
            }
        }
    }

    // Polls only while the screen is visible.
    LaunchedEffect(model) {
        model.onSignedOut = { message -> app.signedOutRemotely(message) }
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            // Notifications may have been allowed in Settings meanwhile.
            model.showGlance(force = true)
            while (isActive) {
                model.refresh()
                delay(POLL_INTERVAL_MILLIS)
            }
        }
    }

    // Sends waiting taps the moment a connection comes back, instead of at
    // the next poll.
    DisposableEffect(model) {
        val connectivity = context.getSystemService(ConnectivityManager::class.java)
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                scope.launch { if (!model.isReachable) model.refresh() }
            }
        }
        val request = NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build()
        runCatching { connectivity.registerNetworkCallback(request, callback) }
        onDispose { runCatching { connectivity.unregisterNetworkCallback(callback) } }
    }

    val now by produceState(Instant.now()) {
        while (true) {
            value = Instant.now()
            delay(1_000)
        }
    }

    // The Project the card is about: the running one, or the one Play
    // would pick back up.
    val running = model.running
    val cardProject = if (running != null) model.project(running.projectId) else model.resumeProject
    val colours = Hiday.colours
    SystemBarIcons(statusBarOnSun = true)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(colours.page)
            .imePadding(),
    ) {
        TitleBar(
            name = model.session.name,
            email = model.session.email,
            organisation = model.session.organisationName,
            webAppUrl = model.webAppUrl,
            onLogOut = {
                scope.launch {
                    val waiting = model.flushBeforeSignOut()
                    if (waiting > 0) unsyncedAtLogout = waiting else app.signOut()
                }
            },
        )

        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            PullToRefreshBox(
                isRefreshing = refreshing,
                onRefresh = {
                    scope.launch {
                        refreshing = true
                        model.refresh(forceSettings = true)
                        refreshing = false
                    }
                },
                modifier = Modifier.fillMaxSize(),
            ) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 14.dp, end = 14.dp, top = 4.dp, bottom = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    model.connectionNotice(now)?.let { notice ->
                        item { Banner(notice, Modifier.padding(top = 6.dp)) }
                    }
                    model.disclosureText?.let { text ->
                        item { Banner(text, Modifier.padding(top = 6.dp)) }
                    }
                    locationNotice?.let { text ->
                        item { Banner(text, Modifier.padding(top = 6.dp)) }
                    }
                    if (model.isBlockedByAllowedApps) {
                        item {
                            Banner(
                                "Your organisation tracks time from the desktop app. Open Hi Day on your computer to start a timer.",
                                Modifier.padding(top = 6.dp),
                            )
                        }
                    }

                    item {
                        TimerCard(
                            model = model,
                            project = cardProject,
                            now = now,
                            onToggle = ::toggle,
                            onChooseTask = { project -> pickingTaskFor = project },
                            modifier = Modifier.padding(top = 10.dp, bottom = 8.dp, end = 5.dp),
                        )
                    }

                    if (model.projectsEnabled) {
                        projectsSection(model, cardProject, search, { search = it }, now, ::tapped)
                    }

                    todaySection(model.todayEntries, model.running?.id, now)
                }

                if (!model.isLoaded) {
                    CircularProgressIndicator(color = colours.text, modifier = Modifier.align(Alignment.Center))
                }
            }

            pickingTaskFor?.let { project ->
                TaskPanel(
                    project = project,
                    model = model,
                    isCurrent = cardProject?.id == project.id,
                    selectedTaskId = if (running != null) running.taskId else model.lastTaskId,
                    onPick = { task ->
                        pickingTaskFor = null
                        start(project, task)
                    },
                    onDismiss = { pickingTaskFor = null },
                )
            }
        }

        StatusBar(model, now)
    }

    model.errorMessage?.let { message ->
        HidayDialog(title = "Something went wrong", message = message, onDismiss = { model.errorMessage = null }) {
            HidayButton("OK", onClick = { model.errorMessage = null })
        }
    }

    model.limitMessage?.let { message ->
        HidayDialog(title = "Timer stopped", message = message, onDismiss = { model.limitMessage = null }) {
            HidayButton("Got it", onClick = { model.limitMessage = null })
        }
    }

    if (unsyncedAtLogout > 0) {
        val count = unsyncedAtLogout
        HidayDialog(
            title = "Some of your time hasn't synced yet",
            message = "$count timer change${if (count == 1) "" else "s"} from this phone haven't reached Hi Day yet. " +
                "They stay saved on this phone and sync the next time you log in here.",
            onDismiss = { unsyncedAtLogout = 0 },
        ) {
            HidayButton("Stay logged in", onClick = { unsyncedAtLogout = 0 })
            HidayButton(
                "Log out anyway",
                kind = ButtonKind.Secondary,
                onClick = {
                    unsyncedAtLogout = 0
                    scope.launch { app.signOut() }
                },
            )
        }
    }
}

/// The desktop's `.titlebar`: Sun, a 3dp Ink rule beneath, the mark and
/// wordmark on the left and the account avatar on the right. It runs up
/// under the phone's status bar, and stays Sun in dark mode too.
@Composable
private fun TitleBar(name: String, email: String, organisation: String, webAppUrl: String?, onLogOut: () -> Unit) {
    Column(Modifier.background(Sun)) {
        Row(
            modifier = Modifier
                .statusBarsPadding()
                .fillMaxWidth()
                .height(52.dp)
                .padding(start = 14.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Image(painterResource(R.drawable.hiday_mark_ink), contentDescription = null, modifier = Modifier.size(24.dp))
            Spacer(Modifier.width(8.dp))
            Text(
                "hi day",
                fontFamily = DisplayFont,
                fontWeight = FontWeight.ExtraBold,
                fontSize = 20.sp,
                letterSpacing = (-0.8).sp,
                color = Ink,
                modifier = Modifier.weight(1f),
            )
            AccountMenu(name = name, email = email, organisation = organisation, webAppUrl = webAppUrl, onLogOut = onLogOut)
        }
        Rule(Ink)
    }
}

/// The 3dp line the desktop draws under its title bar and over its
/// status bar.
@Composable
private fun Rule(colour: Color) {
    Box(
        Modifier
            .fillMaxWidth()
            .height(3.dp)
            .background(colour),
    )
}

private fun initials(name: String, email: String): String {
    val words = name.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
    val letters = when {
        words.size >= 2 -> "${words.first().first()}${words.last().first()}"
        words.size == 1 -> words.first().take(1)
        else -> email.take(1)
    }
    return letters.uppercase()
}

/// The avatar and its menu (`.user-avatar`, `.profile-menu`).
@Composable
private fun AccountMenu(name: String, email: String, organisation: String, webAppUrl: String?, onLogOut: () -> Unit) {
    val context = LocalContext.current
    val colours = Hiday.colours
    var open by remember { mutableStateOf(false) }
    Box {
        Box(
            modifier = Modifier
                .size(48.dp)
                .clip(CircleShape)
                .clickable { open = true }
                .semantics { contentDescription = "Account menu" },
            contentAlignment = Alignment.Center,
        ) {
            // On the Sun title bar, so the same in light and dark.
            Box(
                modifier = Modifier
                    .size(32.dp)
                    .background(Paper, CircleShape)
                    .border(2.dp, Ink, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Text(initials(name, email), color = Ink, fontSize = 12.sp, fontWeight = FontWeight.ExtraBold)
            }
        }
        DropdownMenu(
            expanded = open,
            onDismissRequest = { open = false },
            containerColor = colours.surface,
            shape = RoundedCornerShape(14.dp),
            border = BorderStroke(3.dp, colours.outline),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier.widthIn(min = 220.dp),
        ) {
            Column(Modifier.padding(horizontal = 14.dp, vertical = 6.dp)) {
                Text(
                    name.ifBlank { email },
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Bold,
                    color = colours.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(email, fontSize = 13.sp, color = colours.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(organisation, fontSize = 13.sp, color = colours.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Box(
                Modifier
                    .padding(top = 6.dp)
                    .fillMaxWidth()
                    .height(2.dp)
                    .background(colours.page),
            )
            if (webAppUrl != null) {
                MenuItem("Open Hi Day on the web") {
                    open = false
                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(webAppUrl))) }
                }
            }
            if (TimerWidget.canPin(context)) {
                MenuItem("Add widget to home screen") {
                    open = false
                    TimerWidget.pin(context)
                }
            }
            MenuItem("Log out", colour = colours.error) {
                open = false
                onLogOut()
            }
        }
    }
}

@Composable
private fun MenuItem(text: String, colour: Color = Hiday.colours.text, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(text, color = colour, fontSize = 14.sp, fontWeight = FontWeight.Bold) },
        onClick = onClick,
    )
}

/// The desktop's `.timer-card`: Ink, with a Sun shadow. A greeting and the
/// Stopped pill, the Project and its clock beside the one big toggle, then
/// Today's total and the Task.
@Composable
private fun TimerCard(
    model: TimerModel,
    project: Project?,
    now: Instant,
    onToggle: () -> Unit,
    onChooseTask: (Project) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colours = Hiday.colours
    val running = model.running
    val isRunning = running != null
    // What the clock counts: the running Project's own day, matching its
    // row below, or the last one's, frozen. Without Projects, the day's
    // single bucket.
    val clockSeconds = when {
        running != null -> model.clock.seconds(running.projectId, now)
        model.projectsEnabled -> model.clock.seconds(project?.id, now)
        else -> model.clock.seconds(null, now)
    }
    val hasClock = when {
        isRunning -> true
        model.projectsEnabled -> project != null
        else -> clockSeconds > 0
    }
    val canToggle = !model.isBlockedByAllowedApps && (isRunning || model.canResume)

    Column(
        modifier = modifier
            .fillMaxWidth()
            .hardShadow(Sun, 5.dp, 5.dp, 20.dp)
            .background(colours.card, RoundedCornerShape(20.dp))
            .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                greeting(model.session.name),
                fontFamily = DisplayFont,
                fontWeight = FontWeight.ExtraBold,
                fontSize = 20.sp,
                letterSpacing = (-0.6).sp,
                color = Chalk,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (!isRunning) StatePill("Stopped")
        }

        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                val line = when {
                    running != null -> if (model.projectsEnabled) model.label(running) else "Tracking time"
                    model.elsewhereRunning -> "A timer is running on another device."
                    project != null -> project.name
                    !model.projectsEnabled && hasClock -> "Tracking time"
                    model.projectsEnabled && model.isLoaded -> "Tap a project to start tracking."
                    else -> null
                }
                if (line != null) {
                    Text(line, color = InkSoft, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                if (hasClock) {
                    // Already the biggest text on screen: it grows with the
                    // phone's font size only a little, so it never pushes
                    // the toggle off a narrow phone.
                    val fontScale = LocalDensity.current.fontScale
                    val clockScale = min(fontScale, 1.15f) / fontScale
                    Text(
                        DurationFormat.elapsed(clockSeconds),
                        style = Tabular,
                        fontFamily = DataFont,
                        fontWeight = FontWeight.Bold,
                        fontSize = (38 * clockScale).sp,
                        lineHeight = (40 * clockScale).sp,
                        letterSpacing = (-1.5).sp,
                        color = if (isRunning) Sun else InkSoft,
                        maxLines = 1,
                    )
                }
            }
            TimerToggle(isRunning = isRunning, enabled = canToggle, onClick = onToggle)
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Stat("Today", Modifier.weight(1f)) {
                Text(
                    DurationFormat.elapsed(model.clock.todaySeconds(now)),
                    style = Tabular,
                    fontFamily = DataFont,
                    fontWeight = FontWeight.Medium,
                    fontSize = 15.sp,
                    color = Chalk,
                )
            }
            if (model.projectsEnabled) {
                val canChoose = project != null && (project.taskCount ?: 0) > 0 && !model.isBlockedByAllowedApps
                Stat(
                    "Task",
                    Modifier.weight(1f),
                    onClick = if (canChoose && project != null) ({ onChooseTask(project) }) else null,
                ) {
                    Text(
                        taskLabel(model, project),
                        color = Chalk,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

/// First name only, "Hi, Rinon.", as on the desktop.
private fun greeting(name: String): String {
    val first = name.trim().split(Regex("\\s+")).firstOrNull()?.takeIf { it.isNotEmpty() }
    return if (first != null) "Hi, $first." else "Hi there."
}

/// The Task the card's Project is on: the one picked on this phone, or else
/// its name from today's list (an entry started elsewhere, or a Task picked
/// before names were kept).
private fun taskLabel(model: TimerModel, project: Project?): String {
    val running = model.running
    val taskId = if (running != null) running.taskId else model.lastTaskId
    if (taskId == null || project == null) return "No task"
    if (taskId == model.lastTaskId) model.lastTaskName?.let { return it }
    val entries = model.todayEntries
    val fromToday = if (running != null) {
        entries.firstOrNull { it.id == running.id }?.taskName
    } else {
        entries.firstOrNull { it.projectId == project.id }?.taskName
    }
    return fromToday ?: "Task"
}

@Composable
private fun StatePill(text: String) {
    Row(
        modifier = Modifier
            .border(2.dp, Chalk, RoundedCornerShape(999.dp))
            .padding(horizontal = 10.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            Modifier
                .size(7.dp)
                .background(Chalk, RoundedCornerShape(2.dp)),
        )
        Text(text.uppercase(), color = Chalk, fontSize = 11.sp, fontWeight = FontWeight.ExtraBold, letterSpacing = 0.9.sp)
    }
}

/// `.timer-toggle`: Sun with Play, Volt with Stop, a Chalk outline.
@Composable
private fun TimerToggle(isRunning: Boolean, enabled: Boolean, onClick: () -> Unit) {
    val shape = RoundedCornerShape(16.dp)
    Box(
        modifier = Modifier
            .size(60.dp)
            .alpha(if (enabled) 1f else 0.5f)
            .clip(shape)
            .background(if (isRunning) Volt else Sun)
            .border(3.dp, Chalk, shape)
            .clickable(enabled = enabled, onClick = onClick)
            .semantics { contentDescription = if (isRunning) "Stop timer" else "Start timer" },
        contentAlignment = Alignment.Center,
    ) {
        if (isRunning) {
            Box(
                Modifier
                    .size(18.dp)
                    .background(Ink, RoundedCornerShape(3.dp)),
            )
        } else {
            Icon(Icons.Filled.PlayArrow, contentDescription = null, tint = Ink, modifier = Modifier.size(32.dp))
        }
    }
}

/// `.timer-stat`: a raised box on the card, a small label over its value.
@Composable
private fun Stat(label: String, modifier: Modifier = Modifier, onClick: (() -> Unit)? = null, value: @Composable () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Column(
        modifier = modifier
            .clip(shape)
            .background(Hiday.colours.cardRaised)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(label.uppercase(), color = InkSoft, fontSize = 10.sp, fontWeight = FontWeight.ExtraBold, letterSpacing = 0.8.sp)
        value()
    }
}

private fun LazyListScope.projectsSection(
    model: TimerModel,
    current: Project?,
    search: String,
    onSearch: (String) -> Unit,
    now: Instant,
    onTap: (Project) -> Unit,
) {
    if (model.projects.size > 1 || search.isNotEmpty()) {
        item { SearchField(search, onSearch, "Search projects", Modifier.padding(top = 4.dp, bottom = 4.dp)) }
    }
    item {
        SectionHeading(
            "${model.session.organisationName} · ${if (model.isLoaded) model.projects.size.toString() else "…"}",
            Modifier.padding(top = 4.dp),
        )
    }
    if (model.projects.isEmpty() && model.isLoaded) {
        item { EmptyText("You're not on any projects yet. Ask your manager to add you to one.") }
        return
    }
    val query = search.trim()
    val shown = if (query.isEmpty()) model.projects else model.projects.filter { it.name.contains(query, ignoreCase = true) }
    if (shown.isEmpty() && model.isLoaded) {
        item { EmptyText("No projects match.") }
    }
    items(shown, key = { it.id }) { project ->
        ProjectRow(
            project = project,
            isCurrent = current?.id == project.id,
            isRunning = model.running?.projectId == project.id,
            total = DurationFormat.hoursMinutes(model.clock.seconds(project.id, now)),
            enabled = !model.isBlockedByAllowedApps,
            onTap = { onTap(project) },
        )
    }
}

/// The desktop's project row, with an icon square that shows Play, or
/// three level bars on Mint while it's the one running. The current
/// Project, running or last tracked, is outlined and tinted.
@Composable
private fun ProjectRow(project: Project, isCurrent: Boolean, isRunning: Boolean, total: String, enabled: Boolean, onTap: () -> Unit) {
    val colours = Hiday.colours
    val shape = RoundedCornerShape(14.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .alpha(if (enabled) 1f else 0.5f)
            .clip(shape)
            .background(if (isCurrent) colours.current else colours.surface)
            .border(3.dp, if (isCurrent) colours.currentOutline else Color.Transparent, shape)
            .clickable(enabled = enabled, onClick = onTap)
            .semantics { contentDescription = "${if (isRunning) "Stop tracking" else "Track"} ${project.name}" }
            .padding(start = 10.dp, end = 14.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        RowIcon(running = isRunning, current = isCurrent)
        Text(
            project.name,
            modifier = Modifier.weight(1f),
            fontSize = 15.sp,
            fontWeight = if (isCurrent) FontWeight.ExtraBold else FontWeight.SemiBold,
            color = if (isCurrent) colours.currentText else colours.text,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            total,
            style = Tabular,
            fontFamily = DataFont,
            fontWeight = if (isCurrent) FontWeight.Bold else FontWeight.Medium,
            fontSize = 13.sp,
            color = if (isCurrent) colours.currentText else colours.muted,
        )
    }
}

/// `.project-icon`: Play at rest, Sun when current, three level bars on
/// Mint while running.
@Composable
private fun RowIcon(running: Boolean, current: Boolean) {
    val colours = Hiday.colours
    val shape = RoundedCornerShape(8.dp)
    val bright = running || current
    Box(
        modifier = Modifier
            .size(30.dp)
            .background(
                when {
                    running -> Mint
                    current -> Sun
                    else -> colours.page
                },
                shape,
            )
            .border(2.dp, if (bright) Ink else colours.outline, shape),
        contentAlignment = Alignment.Center,
    ) {
        if (running) {
            LevelBars()
        } else {
            Icon(
                Icons.Filled.PlayArrow,
                contentDescription = null,
                tint = if (bright) Ink else colours.text,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

/// Three Ink bars: this one is live.
@Composable
private fun LevelBars() {
    Row(horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically) {
        for (height in listOf(10, 14, 8)) {
            Box(
                Modifier
                    .size(width = 3.dp, height = height.dp)
                    .background(Ink, RoundedCornerShape(2.dp)),
            )
        }
    }
}

/// Today's entries, newest first, as one card of rows split by thin
/// rules, like the desktop's lists of choices. Each row reads as a
/// timesheet line: when, what, how long. The entry still running is
/// marked the way its Project is above, and counts up.
private fun LazyListScope.todaySection(entries: List<TimesheetEntry>, runningId: String?, now: Instant) {
    item { SectionHeading("Today", Modifier.padding(top = 14.dp)) }
    if (entries.isEmpty()) {
        item { EmptyText("No time tracked yet today.") }
        return
    }
    item {
        val colours = Hiday.colours
        Column(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(14.dp))
                .background(colours.surface),
        ) {
            entries.forEachIndexed { index, entry ->
                if (index > 0) {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(2.dp)
                            .background(colours.page),
                    )
                }
                EntryRow(entry, isThisPhones = entry.id == runningId, now = now)
            }
        }
    }
}

@Composable
private fun EntryRow(entry: TimesheetEntry, isThisPhones: Boolean, now: Instant) {
    val colours = Hiday.colours
    val open = entry.endedAt == null
    val zone = ZoneId.systemDefault()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(if (open) colours.current else Color.Transparent)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.widthIn(min = 64.dp)) {
            Text(
                timeFormat.format(entry.startedAt.atZone(zone)),
                style = Tabular,
                fontFamily = DataFont,
                fontWeight = FontWeight.Medium,
                fontSize = 13.sp,
                color = if (open) colours.currentText else colours.text,
            )
            Text(
                entry.endedAt?.let { timeFormat.format(it.atZone(zone)) } ?: "now",
                style = Tabular,
                fontFamily = DataFont,
                fontWeight = FontWeight.Medium,
                fontSize = 12.sp,
                color = if (open) colours.currentText else colours.muted,
            )
        }
        Column(Modifier.weight(1f)) {
            Text(
                entry.projectName ?: "Time",
                fontSize = 14.sp,
                fontWeight = if (open) FontWeight.ExtraBold else FontWeight.SemiBold,
                color = if (open) colours.currentText else colours.text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            entry.taskName?.let {
                Text(it, fontSize = 13.sp, color = if (open) colours.currentText else colours.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (open) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                // This phone's own run counts up; one on another device is
                // just marked as running.
                if (isThisPhones) {
                    Text(
                        DurationFormat.hoursMinutes(Duration.between(entry.startedAt, now).seconds.toDouble()),
                        style = Tabular,
                        fontFamily = DataFont,
                        fontWeight = FontWeight.Bold,
                        fontSize = 13.sp,
                        color = colours.currentText,
                    )
                }
                Box(
                    Modifier
                        .size(22.dp)
                        .background(Mint, RoundedCornerShape(6.dp))
                        .border(2.dp, Ink, RoundedCornerShape(6.dp))
                        .semantics { contentDescription = "Running" },
                    contentAlignment = Alignment.Center,
                ) {
                    Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
                        for (height in listOf(7, 10, 6)) {
                            Box(
                                Modifier
                                    .size(width = 2.dp, height = height.dp)
                                    .background(Ink, RoundedCornerShape(1.dp)),
                            )
                        }
                    }
                }
            }
        } else {
            Text(
                DurationFormat.hoursMinutes(entry.durationSeconds ?: 0.0),
                style = Tabular,
                fontFamily = DataFont,
                fontWeight = FontWeight.Medium,
                fontSize = 13.sp,
                color = colours.muted,
            )
        }
    }
}

/// The desktop's `.statusbar`: a rule above, a Mint tick and when this
/// phone last heard from Hi Day.
@Composable
private fun StatusBar(model: TimerModel, now: Instant) {
    val colours = Hiday.colours
    Column(Modifier.background(colours.surface)) {
        Rule(colours.outline)
        Row(
            modifier = Modifier
                .navigationBarsPadding()
                .fillMaxWidth()
                .height(40.dp)
                .padding(horizontal = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            val heard = model.lastHeardFromServer
            val offline = !model.isReachable
            val text = when {
                offline -> "Can't reach Hi Day — retrying"
                model.pendingCount > 0 -> "Syncing ${model.pendingCount} change${if (model.pendingCount == 1) "" else "s"}…"
                heard == null -> "Connecting…"
                Duration.between(heard, now) < SYNC_FRESH -> "Synced just now"
                else -> "Synced ${Duration.between(heard, now).toMinutes()} min ago"
            }
            if (!offline) {
                Icon(painterResource(R.drawable.ic_check), contentDescription = null, tint = Mint, modifier = Modifier.size(14.dp))
            }
            Text(text, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = if (offline) colours.error else colours.muted)
        }
    }
}

private val timeFormat = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT)
