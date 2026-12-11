package io.hiday.app.timer

/// What the notification's and the widget's Stop and Start buttons do. A
/// button is just another tap: it goes through the signed-in person's model,
/// and so the same write-first queue as the timer screen (ADR-0041). It
/// sends the tap but doesn't re-read the screen; that happens the next time
/// the app opens. Main thread only.
object TimerActions {
    suspend fun stop(hub: TimerHub) {
        val model = hub.signedInModel() ?: return
        if (model.running == null) return
        model.stop(refreshAfter = false)
    }

    /// Picks the last Project and Task back up, only when no choice is
    /// needed (`TimerModel.canResume`).
    suspend fun resume(hub: TimerHub) {
        val model = hub.signedInModel() ?: return
        if (model.running != null || !model.canResume) return
        model.resume(refreshAfter = false)
    }
}
