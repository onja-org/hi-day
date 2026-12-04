package io.hiday.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import io.hiday.app.glance.OngoingNotification
import io.hiday.app.glance.TimerWidget

/// A reboot clears every alarm and notification, and the phone with a
/// forgotten timer is exactly the one nobody opens hiday on. Building the
/// signed-in person's model from its saved state sets the reminders again
/// and puts the running timer's notification back. An app update keeps the
/// alarms but removes the notification, so it is handled the same way. No
/// network is used.
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        val app = context.applicationContext as HidayApp
        // Gone without the person swiping it away: it comes back.
        OngoingNotification.forgetShownRun(context)
        TimerWidget.redrawAll(context)
        app.hub.signedInModel()
    }
}
