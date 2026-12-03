package io.hiday.app.signin

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.hiday.app.HidayApp
import io.hiday.app.MainActivity
import io.hiday.app.net.ApiClient
import io.hiday.app.net.ApiError
import io.hiday.app.net.PairingStarted
import io.hiday.app.storage.StoredSession
import io.hiday.app.support.AppInfo
import io.hiday.app.support.ServerAddress
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import io.hiday.app.storage.PendingPairing
import java.time.Duration
import java.time.Instant

/// Signs in by device pairing (ADR-0009), the same way the desktop and
/// iPhone apps do: ask the server for a pairing code, have the person
/// approve it in the web app, and poll until the server hands over this
/// phone's device token. The phone never sees the password or the
/// two-step code.
///
/// The web page opens in a Custom Tab, which shares the browser's cookies,
/// so someone already logged in to hiday there only has to confirm. The
/// page never redirects back to the app: the app learns of the approval by
/// polling, then brings itself back to the front, which closes the tab.
class SignInModel(private val app: HidayApp) {
    sealed class Phase {
        data object Idle : Phase()
        data object Starting : Phase()
        data object WaitingForApproval : Phase()
        data class Failed(val message: String) : Phase()
    }

    var phase by mutableStateOf<Phase>(Phase.Idle)
        private set
    var serverText by mutableStateOf(app.sessions.lastServerUrl ?: AppInfo.DEFAULT_SERVER_URL)

    private val scope = MainScope()
    private var pollJob: Job? = null

    /// The sign-in waiting for approval, if any. Kept on disk too, so one
    /// approved while Android had killed hiday still finishes when the
    /// person comes back.
    private var pairing: Pairing? = restorePairing()
        set(value) {
            field = value
            app.sessions.pendingPairing = value?.let { PendingPairing(it.code, it.server, it.startedAt) }
        }

    private class Pairing(val client: ApiClient, val code: String, val server: String, val startedAt: Instant)

    companion object {
        /// The server allows 40 status checks a minute; this stays well under.
        private const val POLL_INTERVAL_MILLIS = 2_000L

        /// Longer than the server keeps a pairing code; older ones are
        /// expired anyway.
        private val PAIRING_LIFETIME: Duration = Duration.ofMinutes(15)
    }

    init {
        if (pairing != null) phase = Phase.WaitingForApproval
    }

    private fun restorePairing(): Pairing? {
        val saved = app.sessions.pendingPairing ?: return null
        if (Duration.between(saved.startedAt, Instant.now()) > PAIRING_LIFETIME) {
            app.sessions.pendingPairing = null
            return null
        }
        return Pairing(ApiClient(saved.server), saved.code, saved.server, saved.startedAt)
    }

    val isWorking: Boolean get() = phase == Phase.Starting || phase == Phase.WaitingForApproval

    fun signIn(context: Context) {
        if (isWorking) return
        val server = ServerAddress.parse(serverText)
        if (server == null) {
            phase = Phase.Failed("Enter a server address starting with https://.")
            return
        }
        phase = Phase.Starting

        scope.launch {
            val client = ApiClient(server)
            val started: PairingStarted = try {
                client.startPairing(app.sessions.deviceFingerprint, AppInfo.osVersion, AppInfo.deviceName)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                phase = Phase.Failed((error as? ApiError)?.message ?: "Could not start signing in.")
                return@launch
            }
            val current = Pairing(client, started.code, server, Instant.now())
            pairing = current
            phase = Phase.WaitingForApproval
            try {
                CustomTabsIntent.Builder().setShowTitle(true).build()
                    .launchUrl(context, Uri.parse(started.approvalUrl))
            } catch (error: Exception) {
                finish(Phase.Failed("No browser is available to sign in with."))
                return@launch
            }
            pollJob = scope.launch { poll(current) }
        }
    }

    fun cancel() {
        pollJob?.cancel()
        pollJob = null
        pairing = null
        phase = Phase.Idle
    }

    /// hiday came back to the front while waiting: the person closed the
    /// browser. They may have approved just before closing it, so check
    /// once more before giving up.
    fun returnedFromBrowser() {
        val current = pairing ?: return
        if (phase != Phase.WaitingForApproval) return
        pollJob?.cancel()
        pollJob = scope.launch {
            if (!checkOnce(current) && isActive) {
                pairing = null
                phase = Phase.Idle
            }
        }
    }

    private suspend fun poll(pairing: Pairing) {
        while (true) {
            if (checkOnce(pairing)) return
            delay(POLL_INTERVAL_MILLIS)
        }
    }

    /// One status check. Returns true once there is nothing left to wait for.
    private suspend fun checkOnce(pairing: Pairing): Boolean {
        val status = try {
            pairing.client.pairingStatus(pairing.code)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            return false // a dropped request; the next check may get through
        }

        return when (status.status) {
            "approved" -> {
                val deviceId = status.deviceId
                val deviceToken = status.deviceToken
                val email = status.email
                val organisationName = status.organisationName
                if (deviceId == null || deviceToken == null || email == null || organisationName == null) {
                    finish(Phase.Failed("Could not finish signing in."))
                    return true
                }
                finish(Phase.Idle)
                app.appModel.signedIn(
                    StoredSession(
                        serverUrl = pairing.server,
                        deviceId = deviceId,
                        deviceToken = deviceToken,
                        userId = status.userId,
                        organisationId = status.organisationId,
                        email = email,
                        name = status.name ?: email,
                        organisationName = organisationName,
                    ),
                )
                bringAppToFront()
                true
            }
            "expired" -> {
                finish(Phase.Failed("That sign-in link expired. Please try again."))
                true
            }
            else -> false
        }
    }

    private fun finish(next: Phase) {
        pollJob?.cancel()
        pollJob = null
        pairing = null
        phase = next
    }

    /// Closes the Custom Tab, which runs in hiday's own task, by bringing
    /// the activity under it back to the top.
    private fun bringAppToFront() {
        val intent = Intent(app, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        app.startActivity(intent)
    }
}
