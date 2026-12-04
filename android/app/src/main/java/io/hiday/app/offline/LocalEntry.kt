package io.hiday.app.offline

import io.hiday.app.net.InstantSerializer
import io.hiday.app.net.TimeEntry
import kotlinx.serialization.Serializable
import java.time.Instant
import java.util.UUID

/// The entry this phone believes it has running: the server's, or one
/// started offline that the server hasn't named yet (`offline-…`).
@Serializable
data class LocalEntry(
    val id: String,
    val projectId: String? = null,
    val taskId: String? = null,
    @Serializable(with = InstantSerializer::class) val startedAt: Instant,
) {
    val isLocal: Boolean get() = id.startsWith(LOCAL_PREFIX)

    constructor(entry: TimeEntry) : this(entry.id, entry.projectId, entry.taskId, entry.startedAt)

    companion object {
        const val LOCAL_PREFIX = "offline-"

        fun newLocal(projectId: String?, taskId: String?, startedAt: Instant) =
            LocalEntry(LOCAL_PREFIX + UUID.randomUUID().toString().lowercase(), projectId, taskId, startedAt)
    }
}
