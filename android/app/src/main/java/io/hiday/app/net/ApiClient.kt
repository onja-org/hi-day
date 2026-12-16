package io.hiday.app.net

import io.hiday.app.support.AppInfo
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.time.Instant

sealed class ApiError(message: String) : Exception(message) {
    /// The request never reached the server (offline, timed out, DNS, TLS).
    data object Unreachable : ApiError("Hi Day can't be reached. Check your connection and try again.")

    /// The device session is gone: revoked by an admin, or signed out elsewhere.
    data class SignedOut(val text: String) : ApiError(text)

    /// The server answered and refused.
    data class Refused(val status: Int, val text: String) : ApiError(text)

    /// The server accepted the request (2xx) but its reply couldn't be read.
    data object UnreadableSuccess : ApiError("Something went wrong. Please try again.")

    data object UnreadableResponse : ApiError("Something went wrong. Please try again.")
}

data class HttpRequest(
    val method: String,
    val url: String,
    val headers: Map<String, String>,
    val body: String?,
    val timeoutMillis: Int,
)

data class HttpResponse(val status: Int, val body: String)

/// How a request reaches the server. Tests swap it for one that never
/// touches the network.
typealias Load = suspend (HttpRequest) -> HttpResponse

/// What the offline queue sends. `ApiClient` in the app; a fake in tests.
interface TimerTransport {
    suspend fun start(
        projectId: String?, taskId: String?, startedAt: Instant?, opId: String, location: LocationFix?,
    ): TimeEntry

    suspend fun stop(entryId: String?, endedAt: Instant?, opId: String, location: LocationFix?): TimeEntry
}

/// Talks to the backend as a paired device: a bearer device token on every
/// `/device/*` call, the organisation implied by the token.
class ApiClient(
    private val baseUrl: String,
    private val deviceToken: String? = null,
    private val load: Load = overNetwork,
) : TimerTransport {

    companion object {
        /// Long enough for a slow mobile network, short enough that a dead
        /// one is reported while the person is still looking at the screen.
        const val TIMEOUT_MILLIS = 15_000

        /// Shorter for timer actions: the offline queue already holds them,
        /// so waiting longer only delays saying it's saved offline.
        const val TIMER_TIMEOUT_MILLIS = 8_000

        val overNetwork: Load = { request -> withContext(Dispatchers.IO) { send(request) } }

        private fun send(request: HttpRequest): HttpResponse {
            val connection = URL(request.url).openConnection() as HttpURLConnection
            try {
                connection.requestMethod = request.method
                connection.connectTimeout = request.timeoutMillis
                connection.readTimeout = request.timeoutMillis
                connection.instanceFollowRedirects = false
                request.headers.forEach { (name, value) -> connection.setRequestProperty(name, value) }
                if (request.body != null) {
                    connection.doOutput = true
                    connection.outputStream.use { it.write(request.body.toByteArray()) }
                }
                val status = connection.responseCode
                val stream = if (status >= 400) connection.errorStream else connection.inputStream
                val body = stream?.bufferedReader()?.use { it.readText() } ?: ""
                return HttpResponse(status, body)
            } finally {
                connection.disconnect()
            }
        }
    }

    // Pairing (ADR-0009): no credentials yet

    suspend fun startPairing(fingerprint: String, osVersion: String, deviceName: String): PairingStarted =
        send("POST", "/device-pairing", body = buildJsonObject {
            put("deviceFingerprint", fingerprint)
            put("platform", "android")
            put("osVersion", osVersion)
            put("hostname", deviceName)
            put("appVersion", AppInfo.version)
        })

    suspend fun pairingStatus(code: String): PairingStatus =
        send("GET", "/device-pairing/${encode(code)}/status")

    // Session

    suspend fun heartbeat() {
        sendIgnoringBody("POST", "/devices/heartbeat", buildJsonObject { put("appVersion", AppInfo.version) })
    }

    suspend fun logout() {
        sendIgnoringBody("POST", "/devices/logout", JsonObject(emptyMap()))
    }

    // Settings

    suspend fun projectsSetting(): ProjectsSetting = send("GET", "/device/projects-setting")

    suspend fun idlePolicy(): IdlePolicy = send("GET", "/device/idle-policy")

    suspend fun captureSettings(): CaptureSettings = send("GET", "/device/capture-settings")

    suspend fun disclosure(): Disclosure = send("GET", "/device/disclosure")

    // Projects

    suspend fun projects(): List<Project> = send("GET", "/device/projects")

    suspend fun tasks(projectId: String): List<ProjectTask> =
        send<TasksResponse>("GET", "/device/projects/${encode(projectId)}/tasks").tasks

    // Timer

    suspend fun current(): CurrentTimer = send("GET", "/device/time-entries/current")

    /// `opId` makes a retried start land on the entry it already wrote
    /// instead of starting a second one. `startedAt` is only for a start
    /// replayed later from the offline queue; left out, the server's clock
    /// decides.
    override suspend fun start(
        projectId: String?, taskId: String?, startedAt: Instant?, opId: String, location: LocationFix?,
    ): TimeEntry {
        val body = buildJsonObject {
            put("opId", opId)
            if (location != null) put("location", HidayJson.encodeToJsonElement(LocationFix.serializer(), location))
            if (taskId != null) put("taskId", taskId)
            if (startedAt != null) put("startedAt", Iso8601.format(startedAt))
        }
        val path = projectId?.let { "/device/projects/${encode(it)}/time-entries/start" }
            ?: "/device/time-entries/start"
        return send("POST", path, body = body, timeoutMillis = TIMER_TIMEOUT_MILLIS)
    }

    /// Without `entryId` the server stops whatever this device has running.
    override suspend fun stop(entryId: String?, endedAt: Instant?, opId: String, location: LocationFix?): TimeEntry {
        val body = buildJsonObject {
            put("opId", opId)
            if (location != null) put("location", HidayJson.encodeToJsonElement(LocationFix.serializer(), location))
            if (entryId != null) put("entryId", entryId)
            if (endedAt != null) put("endedAt", Iso8601.format(endedAt))
        }
        return send("POST", "/device/time-entries/stop", body = body, timeoutMillis = TIMER_TIMEOUT_MILLIS)
    }

    suspend fun totals(from: Instant, to: Instant): CompletedTotals =
        send("GET", "/device/time-entries/totals", query = window(from, to))

    suspend fun entries(from: Instant, to: Instant): List<TimesheetEntry> =
        send("GET", "/device/time-entries", query = window(from, to))

    private fun window(from: Instant, to: Instant) =
        listOf("from" to Iso8601.format(from), "to" to Iso8601.format(to))

    // Transport

    private suspend inline fun <reified T> send(
        method: String,
        path: String,
        query: List<Pair<String, String>> = emptyList(),
        body: JsonObject? = null,
        timeoutMillis: Int = TIMEOUT_MILLIS,
    ): T {
        val text = exchange(method, path, query, body, timeoutMillis)
        return try {
            HidayJson.decodeFromString<T>(text)
        } catch (_: Exception) {
            throw ApiError.UnreadableSuccess
        }
    }

    private suspend fun sendIgnoringBody(method: String, path: String, body: JsonObject) {
        exchange(method, path, emptyList(), body, TIMEOUT_MILLIS)
    }

    /// The body of a 2xx answer, or the error it stands for.
    private suspend fun exchange(
        method: String,
        path: String,
        query: List<Pair<String, String>>,
        body: JsonObject?,
        timeoutMillis: Int,
    ): String {
        val base = baseUrl.trimEnd('/')
        val queryText = if (query.isEmpty()) "" else
            "?" + query.joinToString("&") { (name, value) -> "${encode(name)}=${encode(value)}" }
        val headers = buildMap {
            put("Accept", "application/json")
            if (deviceToken != null) put("Authorization", "Bearer $deviceToken")
            if (body != null) put("Content-Type", "application/json")
        }
        val request = HttpRequest(method, base + path + queryText, headers, body?.toString(), timeoutMillis)

        val response = try {
            load(request)
        } catch (error: IOException) {
            throw ApiError.Unreachable
        } catch (error: IllegalArgumentException) {
            throw ApiError.UnreadableResponse
        }

        if (response.status in 200..299) return response.body

        val message = ErrorBody.message(response.body)
        // DeviceSessionGuard answers 401 only for a missing, expired or
        // revoked session, never for a validation error, so it is safe to
        // sign out locally on it.
        if (response.status == 401) {
            throw ApiError.SignedOut(message ?: "You've been signed out. Please log in again.")
        }
        throw ApiError.Refused(response.status, message ?: "Something went wrong. Please try again.")
    }

    private fun encode(text: String): String = URLEncoder.encode(text, "UTF-8").replace("+", "%20")
}
