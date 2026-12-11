package io.hiday.app.glance

import android.content.Context
import androidx.core.util.AtomicFile
import io.hiday.app.net.HidayJson
import io.hiday.app.offline.writeAtomically
import java.io.File

/// Where the model leaves its `TimerGlance` for the widget, which draws from
/// it without building a model or touching the network. It names the
/// running Project and today's hours, never a credential, and is deleted at
/// sign-out. Like everything hiday keeps, it isn't backed up.
class GlanceStore(file: File) {
    private val atomic = AtomicFile(file)

    @Synchronized
    fun load(): TimerGlance? {
        val text = runCatching { atomic.readFully().decodeToString() }.getOrNull() ?: return null
        return runCatching { HidayJson.decodeFromString(TimerGlance.serializer(), text) }.getOrNull()
    }

    @Synchronized
    fun save(glance: TimerGlance) {
        writeAtomically(atomic, HidayJson.encodeToString(TimerGlance.serializer(), glance))
    }

    @Synchronized
    fun clear() {
        atomic.delete()
    }

    companion object {
        fun of(context: Context) = GlanceStore(File(context.filesDir, "timer-glance.json"))
    }
}
