package io.hiday.app

import android.app.Activity
import android.app.Application
import android.os.Bundle
import io.hiday.app.glance.LiveSurfaces
import io.hiday.app.glance.OngoingNotification
import io.hiday.app.location.PhoneLocator
import io.hiday.app.offline.FilePendingOpStore
import io.hiday.app.offline.FileSnapshotStore
import io.hiday.app.signin.SignInModel
import io.hiday.app.storage.SessionStore
import io.hiday.app.timer.QueueSync
import io.hiday.app.timer.TimerHub
import io.hiday.app.timer.TimerModel
import io.hiday.app.timer.AlarmReminders
import kotlinx.coroutines.MainScope
import java.io.File

class HidayApp : Application() {
    lateinit var sessions: SessionStore
        private set
    lateinit var hub: TimerHub
        private set
    lateinit var reminders: AlarmReminders
        private set

    /// For work that outlives a screen: the notification and widget buttons.
    val scope = MainScope()

    /// How many of hiday's screens are started. Location is only taken
    /// while one is: that's all "while using the app" allows.
    private var startedActivities = 0
    val isOnScreen: Boolean get() = startedActivities > 0

    /// One per process, so the sign-in in progress survives the activity
    /// being recreated while the browser is in front.
    val appModel: AppModel by lazy { AppModel(this) }
    val signIn: SignInModel by lazy { SignInModel(this) }

    /// The queue and the snapshot: plain JSON in the app's private files,
    /// excluded from backups. They hold Project names and times, never a
    /// credential.
    val queueFile: File get() = File(filesDir, "pending-timer-ops.json")
    val snapshotFile: File get() = File(filesDir, "offline-snapshot.json")

    override fun onCreate() {
        super.onCreate()
        registerActivityLifecycleCallbacks(object : ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) { startedActivities += 1 }
            override fun onActivityStopped(activity: Activity) { startedActivities -= 1 }
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
            override fun onActivityResumed(activity: Activity) {}
            override fun onActivityPaused(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {}
        })
        val locator = PhoneLocator(this) { isOnScreen }
        sessions = SessionStore(this)
        reminders = AlarmReminders(this)
        AlarmReminders.createChannel(this)
        OngoingNotification.createChannel(this)
        hub = TimerHub(
            makeModel = { session ->
                TimerModel(
                    session = session,
                    queueStore = FilePendingOpStore(queueFile),
                    snapshots = FileSnapshotStore(snapshotFile),
                    reminders = reminders,
                    backgroundSync = QueueSync(this),
                    surfaces = LiveSurfaces(this, session.organisationName),
                    locator = locator,
                ).also { model ->
                    // Here and not only on the timer screen: a button, the
                    // background sync or a reboot can be the first to hear
                    // that this phone was signed out.
                    model.onSignedOut = { message -> appModel.signedOutRemotely(message) }
                }
            },
            loadSession = { sessions.load() },
        )
    }
}
