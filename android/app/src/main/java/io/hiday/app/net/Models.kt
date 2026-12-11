package io.hiday.app.net

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import java.time.Instant
import java.time.OffsetDateTime
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit

// Wire shapes for the `/device/*` routes: the same contract the desktop and
// iPhone apps use (desktop/src/main/api-client.ts, ios/Hiday/Networking).
// Fields a newer server may add are ignored; fields an older one may omit
// are optional.

object Iso8601 {
    fun parse(text: String): Instant? =
        runCatching { Instant.parse(text) }.getOrNull()
            ?: runCatching { OffsetDateTime.parse(text).toInstant() }.getOrNull()

    /// Millisecond precision, as the backend writes them.
    fun format(instant: Instant): String =
        DateTimeFormatter.ISO_INSTANT.format(instant.truncatedTo(ChronoUnit.MILLIS))
}

object InstantSerializer : KSerializer<Instant> {
    override val descriptor = PrimitiveSerialDescriptor("Instant", PrimitiveKind.STRING)

    override fun serialize(encoder: Encoder, value: Instant) = encoder.encodeString(Iso8601.format(value))

    override fun deserialize(decoder: Decoder): Instant {
        val text = decoder.decodeString()
        return Iso8601.parse(text) ?: throw IllegalArgumentException("Not an ISO 8601 date: $text")
    }
}

/// How every request and every file on the phone is read and written.
val HidayJson = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    // A `null` where a default exists (an older server's `pausedSeconds`)
    // reads as that default instead of failing the whole response.
    coerceInputValues = true
}

@Serializable
data class Project(
    val id: String,
    val name: String,
    val colour: String? = null,
    val taskCount: Int? = null,
)

@Serializable
data class ProjectTask(val id: String, val name: String, val status: String)

@Serializable
data class TasksResponse(val tasks: List<ProjectTask>)

@Serializable
data class ProjectsSetting(val projectsEnabled: Boolean)

@Serializable
data class TimeEntry(
    val id: String,
    val projectId: String? = null,
    val taskId: String? = null,
    @Serializable(with = InstantSerializer::class) val startedAt: Instant,
    @Serializable(with = InstantSerializer::class) val endedAt: Instant? = null,
    val deviceId: String? = null,
    /// Non-null while the entry is paused: the instant the pause began.
    @Serializable(with = InstantSerializer::class) val pausedAt: Instant? = null,
    /// Seconds paused so far across every *closed* pause.
    val pausedSeconds: Double = 0.0,
)

@Serializable
data class LimitReached(val kind: String, val limitHours: Double)

/// `GET /device/time-entries/current`.
@Serializable
data class CurrentTimer(
    /// This phone's own running entry: what its buttons act on.
    val entry: TimeEntry? = null,
    /// A running entry on another device or the web, shown but not controlled.
    val elsewhere: TimeEntry? = null,
    /// The server's clock at the read, so a skewed phone clock can't drift.
    @Serializable(with = InstantSerializer::class) val now: Instant,
    /// Worked seconds across every open entry, shared time counted once (ADR-0022).
    val workedSeconds: Double? = null,
    val limitReached: LimitReached? = null,
)

/// `GET /device/time-entries/totals`: time worked in the window beyond what
/// the open entries cover. The live clock adds those.
@Serializable
data class CompletedTotals(val workedSeconds: Double, val projects: List<ProjectSeconds> = emptyList()) {
    @Serializable
    data class ProjectSeconds(val projectId: String? = null, val seconds: Double)
}

/// One row of `GET /device/time-entries`: today's timesheet.
@Serializable
data class TimesheetEntry(
    val id: String,
    val projectId: String? = null,
    val projectName: String? = null,
    val projectColour: String? = null,
    val taskName: String? = null,
    @Serializable(with = InstantSerializer::class) val startedAt: Instant,
    @Serializable(with = InstantSerializer::class) val endedAt: Instant? = null,
    val durationSeconds: Double? = null,
    val source: String? = null,
)

@Serializable
data class IdlePolicy(val timezone: String? = null)

@Serializable
data class ReminderSettings(val intervalMinutes: Int, val workingHoursPerDay: Double? = null)

/// `GET /device/capture-settings`: only the parts a phone uses.
@Serializable
data class CaptureSettings(
    /// `all`, `desktop_only` or `mobile_only`, with this member's override applied.
    val allowedApps: String? = null,
    val consent: Consent? = null,
    val reminders: ReminderSettings? = null,
    val webAppUrl: String? = null,
    /// Whether to send where the phone was with each start and stop
    /// (ADR-0042). Missing on a server that predates it, which reads as off.
    val locationTracking: Boolean? = null,
) {
    @Serializable
    data class Consent(val required: Boolean)
}

/// `GET /device/disclosure`: the organisation's monitoring notice, if any.
@Serializable
data class Disclosure(val required: Boolean, val text: String? = null)

@Serializable
data class PairingStarted(val code: String, val approvalUrl: String)

@Serializable
data class PairingStatus(
    val status: String,
    val deviceId: String? = null,
    val deviceToken: String? = null,
    val userId: String? = null,
    val organisationId: String? = null,
    val email: String? = null,
    val name: String? = null,
    val organisationName: String? = null,
)

/// Where the phone was when a timer was started or stopped (ADR-0042).
/// Only ever taken at a tap, never tracked in between.
@Serializable
data class LocationFix(val latitude: Double, val longitude: Double, val accuracyMeters: Double) {
    companion object {
        /// A fix the server can use, or null. One worse than a few
        /// kilometres says nothing; the server drops it anyway.
        fun usable(latitude: Double, longitude: Double, accuracyMeters: Double): LocationFix? {
            if (!latitude.isFinite() || !longitude.isFinite() || !accuracyMeters.isFinite()) return null
            if (latitude !in -90.0..90.0 || longitude !in -180.0..180.0) return null
            if (accuracyMeters < 0 || accuracyMeters > 5000) return null
            return LocationFix(latitude, longitude, accuracyMeters)
        }
    }
}

/// The error body Nest returns: `message` is a string or a list of them.
object ErrorBody {
    fun message(body: String): String? {
        val element = runCatching { HidayJson.parseToJsonElement(body).jsonObject["message"] }.getOrNull()
        return when (element) {
            is JsonPrimitive -> element.contentOrNull
            is JsonArray -> (element.firstOrNull() as? JsonPrimitive)?.contentOrNull
            else -> null
        }
    }
}
