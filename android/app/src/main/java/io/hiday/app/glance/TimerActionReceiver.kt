package io.hiday.app.glance

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import io.hiday.app.HidayApp
import io.hiday.app.timer.TimerActions
import kotlinx.coroutines.launch

/// The Stop and Start buttons on the notification and the widget. Runs in
/// the app's process (started if need be) and goes through `TimerHub`, so a
/// button tap is recorded in the same queue as a tap on the timer screen.
class TimerActionReceiver : BroadcastReceiver() {
    companion object {
        const val STOP = "io.hiday.app.action.STOP_TIMER"
        const val RESUME = "io.hiday.app.action.RESUME_TIMER"

        fun pendingIntent(context: Context, action: String): PendingIntent = PendingIntent.getBroadcast(
            context,
            if (action == STOP) 1 else 2,
            Intent(context, TimerActionReceiver::class.java).setAction(action),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext as HidayApp
        val pending = goAsync()
        app.scope.launch {
            try {
                when (intent.action) {
                    STOP -> TimerActions.stop(app.hub)
                    RESUME -> TimerActions.resume(app.hub)
                }
            } finally {
                pending.finish()
            }
        }
    }
}
