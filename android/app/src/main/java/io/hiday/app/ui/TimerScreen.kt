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
import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AccountCircle
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import io.hiday.app.AppModel
import io.hiday.app.glance.TimerWidget
import io.hiday.app.location.PhoneLocator
import io.hiday.app.net.Project
import io.hiday.app.net.TimesheetEntry
import io.hiday.app.support.DurationFormat
import io.hiday.app.support.ProjectColour
import io.hiday.app.timer.TimerModel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/// How often the open screen re-reads the timer, as the desktop does.
private const val POLL_INTERVAL_MILLIS = 15_000L

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TimerScreen(app: AppModel, model: TimerModel) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var pickingTaskFor by remember { mutableStateOf<Project?>(null) }
    var unsyncedAtLogout by remember { mutableIntStateOf(0) }
    var refreshing by remember { mutableStateOf(false) }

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

    fun start(project: Project?, task: io.hiday.app.net.ProjectTask?) {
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

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(model.session.organisationName, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                actions = {
                    AccountMenu(
                        email = model.session.email,
                        webAppUrl = model.webAppUrl,
                        onLogOut = {
                            scope.launch {
                                val waiting = model.flushBeforeSignOut()
                                if (waiting > 0) unsyncedAtLogout = waiting else app.signOut()
                            }
                        },
                    )
                },
            )
        },
    ) { padding ->
        PullToRefreshBox(
            isRefreshing = refreshing,
            onRefresh = {
                scope.launch {
                    refreshing = true
                    model.refresh(forceSettings = true)
                    refreshing = false
                }
            },
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                model.connectionNotice(now)?.let { notice ->
                    item { Notice(notice, Icons.Outlined.Warning) }
                }
                model.disclosureText?.let { text ->
                    item { Notice(text, Icons.Outlined.Info, subtle = true) }
                }
                locationNotice?.let { text ->
                    item { Notice(text, Icons.Outlined.LocationOn, subtle = true) }
                }
                if (model.isBlockedByAllowedApps) {
                    item {
                        Notice(
                            "Your organisation tracks time from the desktop app. Open hiday on your computer to start a timer.",
                            Icons.Outlined.Info,
                        )
                    }
                }

                item {
                    TimerHeader(
                        model = model,
                        now = now,
                        onStop = { scope.launch { model.stop() } },
                        onResume = {
                            scope.launch {
                                model.resume()
                                askForNotificationsOnce()
                            }
                        },
                    )
                }

                if (model.projectsEnabled) projectsSection(model, now, ::tapped)

                todaySection(model.todayEntries)
            }

            if (!model.isLoaded) {
                CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
            }
        }
    }

    pickingTaskFor?.let { project ->
        TaskPicker(
            project = project,
            model = model,
            onPick = { task ->
                pickingTaskFor = null
                start(project, task)
            },
            onDismiss = { pickingTaskFor = null },
        )
    }

    model.errorMessage?.let { message ->
        AlertDialog(
            onDismissRequest = { model.errorMessage = null },
            title = { Text("Something went wrong") },
            text = { Text(message) },
            confirmButton = { TextButton(onClick = { model.errorMessage = null }) { Text("OK") } },
        )
    }

    model.limitMessage?.let { message ->
        AlertDialog(
            onDismissRequest = { model.limitMessage = null },
            title = { Text("Timer stopped") },
            text = { Text(message) },
            confirmButton = { TextButton(onClick = { model.limitMessage = null }) { Text("OK") } },
        )
    }

    if (unsyncedAtLogout > 0) {
        val count = unsyncedAtLogout
        AlertDialog(
            onDismissRequest = { unsyncedAtLogout = 0 },
            title = { Text("Some of your time hasn't synced yet") },
            text = {
                Text(
                    "$count timer change${if (count == 1) "" else "s"} from this phone haven't reached hiday yet. " +
                        "They stay saved on this phone and sync the next time you log in here.",
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    unsyncedAtLogout = 0
                    scope.launch { app.signOut() }
                }) { Text("Log out anyway", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { unsyncedAtLogout = 0 }) { Text("Stay logged in") } },
        )
    }
}

@Composable
private fun AccountMenu(email: String, webAppUrl: String?, onLogOut: () -> Unit) {
    val context = LocalContext.current
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton(onClick = { open = true }) {
            Icon(Icons.Filled.AccountCircle, contentDescription = "Account")
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            DropdownMenuItem(text = { Text(email, style = MaterialTheme.typography.bodySmall) }, onClick = {}, enabled = false)
            if (webAppUrl != null) {
                DropdownMenuItem(
                    text = { Text("Open hiday on the web") },
                    onClick = {
                        open = false
                        runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(webAppUrl))) }
                    },
                )
            }
            if (TimerWidget.canPin(context)) {
                DropdownMenuItem(
                    text = { Text("Add widget to home screen") },
                    onClick = {
                        open = false
                        TimerWidget.pin(context)
                    },
                )
            }
            DropdownMenuItem(
                text = { Text("Log out", color = MaterialTheme.colorScheme.error) },
                onClick = {
                    open = false
                    onLogOut()
                },
            )
        }
    }
}

@Composable
private fun Notice(text: String, icon: ImageVector, subtle: Boolean = false) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.surfaceVariant, RoundedCornerShape(12.dp))
            .padding(12.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(icon, contentDescription = null, modifier = Modifier.size(18.dp))
        Text(
            text,
            style = if (subtle) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
            color = if (subtle) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
        )
    }
}

/// The big clock and the controls for this phone's own timer.
@Composable
private fun TimerHeader(model: TimerModel, now: Instant, onStop: () -> Unit, onResume: () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                DurationFormat.clock(model.clock.todaySeconds(now)),
                fontSize = 56.sp,
                fontWeight = FontWeight.SemiBold,
                // Tabular digits: the clock doesn't shift as it ticks.
                style = Tabular,
            )
            Text("Today", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }

        val running = model.running
        when {
            running != null -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Dot(model.project(running.projectId)?.colour, 10)
                Text(
                    if (model.projectsEnabled) model.label(running) else "Tracking",
                    style = MaterialTheme.typography.titleMedium,
                )
            }
            model.elsewhereRunning -> Text(
                "A timer is running on another device.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            model.projectsEnabled && model.isLoaded && model.resumeProject == null -> Text(
                "Tap a project to start tracking.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        // One toggle, as on the desktop: Stop while running, otherwise Play,
        // which picks the last Project back up. There is no separate pause:
        // on the device routes a pause ends the entry, exactly like a stop.
        if (running != null) {
            Button(
                onClick = onStop,
                colors = ButtonDefaults.buttonColors(containerColor = Danger),
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp),
            ) { Text("Stop") }
        } else if (model.isLoaded && (!model.projectsEnabled || model.resumeProject != null)) {
            val project = model.resumeProject
            Button(
                onClick = onResume,
                enabled = !model.isBlockedByAllowedApps,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp),
            ) {
                Icon(Icons.Filled.PlayArrow, contentDescription = null)
                Spacer(Modifier.width(6.dp))
                Text(if (model.projectsEnabled && project != null) "Resume ${project.name}" else "Start")
            }
        }

        if (model.pendingCount > 0 && model.isReachable) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Icon(Icons.Outlined.Refresh, contentDescription = null, modifier = Modifier.size(14.dp))
                Text(
                    "Syncing ${model.pendingCount} change${if (model.pendingCount == 1) "" else "s"}…",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

private fun LazyListScope.projectsSection(model: TimerModel, now: Instant, onTap: (Project) -> Unit) {
    item { SectionTitle("Projects") }
    if (model.projects.isEmpty() && model.isLoaded) {
        item {
            Text(
                "You're not on any projects yet. Ask your manager to add you to one.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
    items(model.projects, key = { it.id }) { project ->
        val runningHere = model.running?.projectId == project.id
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(MaterialTheme.colorScheme.surfaceContainerLow, RoundedCornerShape(12.dp))
                .clickable(enabled = !model.isBlockedByAllowedApps) { onTap(project) }
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Dot(project.colour, 12)
            Text(project.name, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(
                DurationFormat.short(model.clock.seconds(project.id, now)),
                style = MaterialTheme.typography.bodyMedium.merge(Tabular),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Box(
                modifier = Modifier
                    .size(28.dp)
                    .background(if (runningHere) Danger else MaterialTheme.colorScheme.primary, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                if (runningHere) {
                    Box(Modifier.size(10.dp).background(Color.White, RoundedCornerShape(2.dp)))
                } else {
                    Icon(Icons.Filled.PlayArrow, contentDescription = "Start", tint = Color.White, modifier = Modifier.size(18.dp))
                }
            }
        }
    }
}

private fun LazyListScope.todaySection(entries: List<TimesheetEntry>) {
    item { SectionTitle("Today") }
    if (entries.isEmpty()) {
        item {
            Text(
                "No time tracked yet today.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
    items(entries, key = { it.id }) { entry ->
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 6.dp),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(Modifier.padding(top = 6.dp)) { Dot(entry.projectColour, 8) }
            Column(Modifier.weight(1f)) {
                Text(entry.projectName ?: "Time", style = MaterialTheme.typography.bodyMedium)
                entry.taskName?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Text(range(entry), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            val seconds = entry.durationSeconds
            if (seconds != null) {
                Text(DurationFormat.short(seconds), style = MaterialTheme.typography.bodyMedium.merge(Tabular))
            } else {
                Text("Running", style = MaterialTheme.typography.labelMedium, color = Success, fontWeight = FontWeight.SemiBold)
            }
        }
        HorizontalDivider()
    }
    item { Spacer(Modifier.height(24.dp)) }
}

private val Tabular = TextStyle(fontFeatureSettings = "tnum")

private val timeFormat = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT)

private fun range(entry: TimesheetEntry): String {
    val zone = ZoneId.systemDefault()
    val start = timeFormat.format(entry.startedAt.atZone(zone))
    val end = entry.endedAt ?: return "$start – now"
    return "$start – ${timeFormat.format(end.atZone(zone))}"
}

@Composable
private fun SectionTitle(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.titleSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(top = 12.dp, bottom = 4.dp),
    )
}

@Composable
fun Dot(colour: String?, size: Int) {
    Box(
        Modifier
            .size(size.dp)
            .background(Color(ProjectColour.argb(colour)), CircleShape),
    )
}
