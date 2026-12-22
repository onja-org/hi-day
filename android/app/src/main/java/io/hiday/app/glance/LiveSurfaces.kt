package io.hiday.app.glance

import android.content.Context

/// The notification and the widget, kept in step with the model.
class LiveSurfaces(private val context: Context, private val organisationName: String) : TimerSurfaces {
    override fun show(glance: TimerGlance) {
        GlanceStore.of(context).save(glance)
        TimerWidget.redrawAll(context)
        OngoingNotification.sync(context, glance, organisationName)
    }

    override fun clear() = clearAll(context)

    companion object {
        /// At sign-out: the glance names this person's Project and hours.
        fun clearAll(context: Context) {
            GlanceStore.of(context).clear()
            TimerWidget.redrawAll(context)
            OngoingNotification.clear(context)
        }
    }
}
