package io.hiday.app.timer

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import io.hiday.app.BuildConfig
import io.hiday.app.R
import io.hiday.app.glance.OngoingNotification
import io.hiday.app.glance.TimerActionReceiver
import java.time.Duration
import java.time.Instant

/// "Still working?" notifications while a timer runs.
///
/// A phone's timer is never closed by the server for going quiet (ADR-0039),
/// so a forgotten one keeps counting. The reminders are set on the phone
/// when the timer starts, so they arrive with no connection, and withdrawn
/// when it stops. `setAndAllowWhileIdle` goes off even while the phone
/// dozes, which is exactly when a timer gets forgotten, and needs no
/// permission. It is inexact, so one alarm steps towards each reminder
/// (`ReminderSchedule`). Alarms don't survive a reboot: `BootReceiver`
/// builds the model again, which sets them again (ADR-0045).
class AlarmReminders(
    private val context: Context,
    private val hour: Duration = Duration.ofSeconds(BuildConfig.REMINDER_HOUR_SECONDS),
) : TimerReminders {
    companion object {
        const val CHANNEL = "running-timer"
        private const val TAG = "running-timer-reminder"
        private const val ACTION = "io.hiday.app.action.TIMER_REMINDER"
        private const val PREFS = "hiday-reminders"

        fun createChannel(context: Context) {
            val channel = NotificationChannel(
                CHANNEL, context.getString(R.string.channel_reminders), NotificationManager.IMPORTANCE_DEFAULT,
            )
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }

    private val alarms get() = context.getSystemService(AlarmManager::class.java)
    private val prefs get() = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /// The one alarm, replaced each time it is set.
    private fun wakeIntent(create: Boolean): PendingIntent? = PendingIntent.getBroadcast(
        context, 0, Intent(context, Receiver::class.java).setAction(ACTION),
        PendingIntent.FLAG_IMMUTABLE or if (create) PendingIntent.FLAG_UPDATE_CURRENT else PendingIntent.FLAG_NO_CREATE,
    )

    override fun schedule(startedAt: Instant, label: String) {
        val now = Instant.now()
        val sameRun = prefs.getLong("started", -1) == startedAt.toEpochMilli()
        // Set again for the same run (the app reopened, or after a reboot):
        // what was already shown stays shown.
        val shown = if (sameRun) prefs.getInt("shown", 0) else ReminderSchedule.alreadyPast(startedAt, now, hour)
        prefs.edit()
            .putLong("started", startedAt.toEpochMilli())
            .putString("label", label)
            .putInt("shown", shown)
            .apply()
        if (!sameRun) cancelShown()
        setWake(ReminderSchedule.step(startedAt, shown, now, hour).wakeAt)
    }

    override fun cancelAll() {
        wakeIntent(create = false)?.let {
            alarms.cancel(it)
            it.cancel()
        }
        prefs.edit().clear().apply()
        cancelShown()
    }

    /// The alarm went off: show a reminder if one is due, and step on.
    fun wake() {
        val started = prefs.getLong("started", -1).takeIf { it >= 0 }?.let(Instant::ofEpochMilli) ?: return
        val step = ReminderSchedule.step(started, prefs.getInt("shown", 0), Instant.now(), hour)
        step.show?.let { reminder ->
            show(reminder.hours, prefs.getString("label", null) ?: context.getString(R.string.your_timer))
            prefs.edit().putInt("shown", reminder.hours).apply()
        }
        setWake(step.wakeAt)
    }

    private fun setWake(at: Instant?) {
        val intent = wakeIntent(create = true) ?: return
        if (at == null) {
            alarms.cancel(intent)
            return
        }
        alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at.toEpochMilli(), intent)
    }

    private fun show(hours: Int, label: String) {
        if (!OngoingNotification.canNotify(context)) return
        if (OngoingNotification.remind(context, context.getString(R.string.reminder_short, hours), CHANNEL)) return
        val body = context.getString(R.string.reminder_body, label, hours)
        val notification = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(R.string.reminder_title))
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(OngoingNotification.openApp(context))
            .setAutoCancel(true)
            .addAction(
                R.drawable.ic_stop, context.getString(R.string.stop),
                TimerActionReceiver.pendingIntent(context, TimerActionReceiver.STOP),
            )
            .build()
        context.getSystemService(NotificationManager::class.java).notify(TAG, 0, notification)
    }

    private fun cancelShown() = context.getSystemService(NotificationManager::class.java).cancel(TAG, 0)

    class Receiver : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            AlarmReminders(context).wake()
        }
    }
}
