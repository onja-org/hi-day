package io.hiday.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.hiday.app.glance.LiveSurfaces
import io.hiday.app.net.ApiClient
import io.hiday.app.offline.FileSnapshotStore
import io.hiday.app.storage.StoredSession

/// Whether this phone is signed in, and as whom. Main thread only.
class AppModel(private val app: HidayApp) {
    var session by mutableStateOf(app.sessions.load())
        private set

    /// Shown on the sign-in screen after being signed out remotely.
    var signedOutMessage by mutableStateOf<String?>(null)

    fun signedIn(session: StoredSession) {
        app.sessions.save(session)
        signedOutMessage = null
        this.session = session
    }

    /// The person chose to sign out: tell the server (best effort), then forget.
    suspend fun signOut() {
        session?.let { current ->
            runCatching { ApiClient(current.serverUrl, current.deviceToken).logout() }
        }
        forget(null)
    }

    /// The server no longer accepts this phone's token.
    fun signedOutRemotely(message: String) = forget(message)

    private fun forget(message: String?) {
        app.sessions.clear()
        // The cache shows this person's Projects and hours; the next person
        // to sign in here mustn't see them. Queued taps are kept: they are
        // owner-stamped hours that only this person's next login can send.
        FileSnapshotStore(app.snapshotFile).clear()
        app.reminders.cancelAll()
        LiveSurfaces.clearAll(app)
        app.hub.forget()
        signedOutMessage = message
        session = null
    }
}
