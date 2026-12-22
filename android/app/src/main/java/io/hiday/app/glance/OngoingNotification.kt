package io.hiday.app.glance

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import io.hiday.app.MainActivity
import io.hiday.app.R
import io.hiday.app.support.ProjectColour
import java.time.Instant

/// The "timer running" notification: the Project, a clock the system counts
/// by itself, and Stop. It is an ordinary ongoing notification, not a
/// foreground service: the server owns the timer, so nothing has to keep
/// running on the phone (ADR-0045). Posted when this phone's timer starts
/// and withdrawn when it stops, following `OngoingPlan`.
object OngoingNotification {
    /// Default importance, so it shows on the Lock Screen and outside the
    /// "Silent" group (which hides it there), but with no sound or vibration.
    /// A channel's importance can't change once made, hence the new id.
    const val CHANNEL = "timer-on-this-phone"
    private const val ID = 1
    private const val PREFS = "hiday-surfaces"
    private const val SHOWN_RUN_KEY = "ongoing-run-since"

    fun createChannel(context: Context) {
        val channel = NotificationChannel(
            CHANNEL, context.getString(R.string.channel_running), NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = context.getString(R.string.channel_running_description)
            setSound(null, null)
            enableVibration(false)
            setShowBadge(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    fun sync(context: Context, glance: TimerGlance?, organisationName: String) {
        val manager = context.getSystemService(NotificationManager::class.java)
        val showing = manager.activeNotifications.any { it.id == ID && it.tag == null }
        when (OngoingPlan.step(glance, showing, shownRunSince(context))) {
            OngoingPlan.Step.NOTHING -> Unit
            OngoingPlan.Step.END -> {
                manager.cancel(ID)
                setShownRunSince(context, null)
            }
            OngoingPlan.Step.SHOW -> {
                // Not allowed: nothing to show, and the run isn't remembered,
                // so it appears once notifications are allowed.
                if (!canNotify(context) || glance?.runningSince == null) return
                manager.notify(ID, build(context, glance, CHANNEL, organisationName, alert = false))
                setShownRunSince(context, glance.runningSince)
            }
        }
    }

    /// A "still running" reminder is due. If this notification is showing,
    /// it becomes the reminder: posted again with the reminder's text on the
    /// reminders' channel, so it alerts. One notification then carries both,
    /// with Stop at hand; two would be bundled by Android, hiding Stop a
    /// level deeper. Returns false when it isn't showing (swiped away), and
    /// the reminder is posted on its own.
    fun remind(context: Context, text: String, channel: String): Boolean {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (manager.activeNotifications.none { it.id == ID && it.tag == null }) return false
        val glance = GlanceStore.of(context).load()
        if (glance?.state != TimerGlance.State.RUNNING || glance.runningSince == null) return false
        manager.notify(ID, build(context, glance, channel, text, alert = true))
        return true
    }

    /// After a reboot or an update nothing is showing, and it should come back.
    fun forgetShownRun(context: Context) = setShownRunSince(context, null)

    fun clear(context: Context) {
        context.getSystemService(NotificationManager::class.java).cancel(ID)
        setShownRunSince(context, null)
    }

    private fun build(context: Context, glance: TimerGlance, channel: String, text: String, alert: Boolean): Notification {
        val since = glance.runningSince!!
        val stop = TimerActionReceiver.pendingIntent(context, TimerActionReceiver.STOP)
        return NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ProjectColour.argb(glance.colour).toInt())
            .setContentTitle(glance.label ?: context.getString(R.string.tracking))
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setWhen(since.toEpochMilli())
            .setShowWhen(true)
            .setUsesChronometer(true)
            .setOngoing(true)
            .setOnlyAlertOnce(!alert)
            .setCategory(NotificationCompat.CATEGORY_STOPWATCH)
            // The Project shows on the Lock Screen and Stop works without
            // unlocking: that's what it is for (ADR-0043).
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(openApp(context))
            .addAction(R.drawable.ic_stop, context.getString(R.string.stop), stop)
            .build()
    }

    fun openApp(context: Context): PendingIntent = PendingIntent.getActivity(
        context, 0,
        Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    fun canNotify(context: Context): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    private fun shownRunSince(context: Context): Instant? {
        val millis = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getLong(SHOWN_RUN_KEY, -1)
        return if (millis < 0) null else Instant.ofEpochMilli(millis)
    }

    private fun setShownRunSince(context: Context, since: Instant?) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().apply {
            if (since == null) remove(SHOWN_RUN_KEY) else putLong(SHOWN_RUN_KEY, since.toEpochMilli())
        }.apply()
    }
}
