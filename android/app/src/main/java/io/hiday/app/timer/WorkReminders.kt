package io.hiday.app.timer

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import io.hiday.app.MainActivity
import io.hiday.app.R
import java.time.Duration
import java.time.Instant
import java.util.concurrent.TimeUnit

/// "Still working?" notifications while a timer runs.
///
/// A phone's timer is never closed by the server for going quiet (ADR-0039),
/// so a forgotten one keeps counting. These are scheduled on the phone when
/// the timer starts, so they arrive with no connection, and withdrawn when
/// it stops. WorkManager keeps them across a reboot; they may arrive a few
/// minutes late while the phone dozes, which is fine for a two-hour nudge.
class WorkReminders(private val context: Context) : TimerReminders {
    companion object {
        /// Every two hours of running, up to twelve.
        val REMINDER_HOURS = listOf(2, 4, 6, 8, 10, 12)
        private const val TAG = "running-timer-reminder"
        const val CHANNEL = "running-timer"

        fun createChannel(context: Context) {
            val channel = NotificationChannel(
                CHANNEL, context.getString(R.string.channel_reminders), NotificationManager.IMPORTANCE_DEFAULT,
            )
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }

    override fun schedule(startedAt: Instant, label: String) {
        val work = WorkManager.getInstance(context)
        cancelAll()
        val now = Instant.now()
        for (hours in REMINDER_HOURS) {
            val delay = Duration.between(now, startedAt.plus(Duration.ofHours(hours.toLong())))
            if (delay.seconds <= 1) continue
            val request = OneTimeWorkRequestBuilder<ReminderWorker>()
                .setInitialDelay(delay.toMillis(), TimeUnit.MILLISECONDS)
                .setInputData(workDataOf("hours" to hours, "label" to label))
                .addTag(TAG)
                .build()
            // Fixed names, so scheduling again replaces rather than adds.
            work.enqueueUniqueWork("$TAG-${hours}h", ExistingWorkPolicy.REPLACE, request)
        }
    }

    override fun cancelAll() {
        WorkManager.getInstance(context).cancelAllWorkByTag(TAG)
        NotificationManagerCompat.from(context).cancel(TAG, 0)
    }

    class ReminderWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
        override suspend fun doWork(): Result {
            val hours = inputData.getInt("hours", 2)
            val label = inputData.getString("label") ?: "Your timer"
            if (Build.VERSION.SDK_INT >= 33 &&
                ContextCompat.checkSelfPermission(applicationContext, Manifest.permission.POST_NOTIFICATIONS) !=
                PackageManager.PERMISSION_GRANTED
            ) {
                return Result.success()
            }
            val open = PendingIntent.getActivity(
                applicationContext, 0,
                Intent(applicationContext, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE,
            )
            val notification = NotificationCompat.Builder(applicationContext, CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(applicationContext.getString(R.string.reminder_title))
                .setContentText(applicationContext.getString(R.string.reminder_body, label, hours))
                .setStyle(NotificationCompat.BigTextStyle()
                    .bigText(applicationContext.getString(R.string.reminder_body, label, hours)))
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
            NotificationManagerCompat.from(applicationContext).notify(TAG, 0, notification)
            return Result.success()
        }
    }
}
