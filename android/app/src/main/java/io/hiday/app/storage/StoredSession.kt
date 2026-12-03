package io.hiday.app.storage

import kotlinx.serialization.Serializable

/// Who this phone is signed in as, and where. Kept encrypted with a key in
/// the Android Keystore because the device token is a long-lived credential.
@Serializable
data class StoredSession(
    val serverUrl: String,
    val deviceId: String,
    val deviceToken: String,
    val userId: String? = null,
    val organisationId: String? = null,
    val email: String,
    val name: String,
    val organisationName: String,
) {
    /// Who queued actions and cached figures belong to: the person *and*
    /// the organisation, so neither reaches another person's timesheet or
    /// screen. Email only for a pairing that didn't return ids. The same
    /// format as the iPhone app's.
    val owner: String
        get() = if (userId != null && organisationId != null) "user:$userId|org:$organisationId"
        else "email:${email.lowercase()}"
}
