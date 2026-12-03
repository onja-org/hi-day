package io.hiday.app

import android.app.Application
import io.hiday.app.offline.FilePendingOpStore
import io.hiday.app.offline.FileSnapshotStore
import io.hiday.app.signin.SignInModel
import io.hiday.app.storage.SessionStore
import io.hiday.app.timer.QueueSync
import io.hiday.app.timer.TimerHub
import io.hiday.app.timer.TimerModel
import io.hiday.app.timer.WorkReminders
import java.io.File

class HidayApp : Application() {
    lateinit var sessions: SessionStore
        private set
    lateinit var hub: TimerHub
        private set
    lateinit var reminders: WorkReminders
        private set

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
        sessions = SessionStore(this)
        reminders = WorkReminders(this)
        WorkReminders.createChannel(this)
        hub = TimerHub(
            makeModel = { session ->
                TimerModel(
                    session = session,
                    queueStore = FilePendingOpStore(queueFile),
                    snapshots = FileSnapshotStore(snapshotFile),
                    reminders = reminders,
                    backgroundSync = QueueSync(this),
                )
            },
            loadSession = { sessions.load() },
        )
    }
}
