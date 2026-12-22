package io.hiday.app.timer

import io.hiday.app.storage.StoredSession

/// Holds the one `TimerModel` for the signed-in person.
///
/// The screen and the background sync (and later the notification and
/// widget buttons) must share it: two models would mean two queues writing
/// the same file, and a tap could be lost between them. Used from the main
/// thread only.
class TimerHub(
    private val makeModel: (StoredSession) -> TimerModel,
    private val loadSession: () -> StoredSession?,
) {
    var model: TimerModel? = null
        private set

    /// The model for `session`: the one already open, or a new one for a
    /// different sign-in.
    fun model(session: StoredSession): TimerModel {
        model?.takeIf { it.session.deviceToken == session.deviceToken }?.let { return it }
        return makeModel(session).also { model = it }
    }

    /// The signed-in person's model, or null when nobody is signed in.
    fun signedInModel(): TimerModel? = model ?: loadSession()?.let(::model)

    /// Signed out: the next sign-in starts from a fresh model.
    fun forget() {
        model = null
    }
}
