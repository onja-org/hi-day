package io.hiday.app.glance

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.view.View
import android.widget.RemoteViews
import io.hiday.app.R
import io.hiday.app.support.DurationFormat
import java.time.Instant

/// The home-screen widget: the running Project and its clock, today's
/// total, and Stop or Start. It draws from the saved `TimerGlance` only, so
/// it never builds a model or touches the network. Clocks are chronometers
/// that count by themselves; the model redraws it on a real change, and an
/// alarm redraws it when the organisation's day ends.
class TimerWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        // Also after a reboot: a chronometer's base is time since boot, so
        // it is worked out again from the glance.
        redrawAll(context)
    }

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == REDRAW) redrawAll(context) else super.onReceive(context, intent)
    }

    override fun onDisabled(context: Context) {
        context.getSystemService(AlarmManager::class.java).cancel(dayEndRedraw(context))
    }

    companion object {
        private const val REDRAW = "io.hiday.app.action.REDRAW_WIDGET"
        private const val DAY_END_WINDOW_MILLIS = 10 * 60 * 1000L

        /// Whether the launcher can add the widget for the person, from a
        /// menu item rather than by long-pressing the home screen.
        fun canPin(context: Context): Boolean =
            AppWidgetManager.getInstance(context)?.isRequestPinAppWidgetSupported == true

        /// Asks the launcher to add the widget; it shows its own dialog.
        fun pin(context: Context) {
            AppWidgetManager.getInstance(context)
                ?.requestPinAppWidget(ComponentName(context, TimerWidget::class.java), null, null)
        }

        fun redrawAll(context: Context) {
            val manager = AppWidgetManager.getInstance(context) ?: return
            val ids = manager.getAppWidgetIds(ComponentName(context, TimerWidget::class.java))
            if (ids.isEmpty()) return
            val glance = GlanceStore.of(context).load()
            manager.updateAppWidget(ids, render(context, glance, Instant.now()))
            scheduleDayEndRedraw(context, glance, Instant.now())
        }

        private fun render(context: Context, glance: TimerGlance?, now: Instant): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_timer)
            views.setOnClickPendingIntent(R.id.widget_root, OngoingNotification.openApp(context))

            if (glance == null) {
                views.setTextViewText(R.id.title, context.getString(R.string.app_name))
                views.setViewVisibility(R.id.dot, View.GONE)
                views.setViewVisibility(R.id.main_clock, View.GONE)
                views.setViewVisibility(R.id.main_static, View.GONE)
                views.setViewVisibility(R.id.caption, View.GONE)
                views.setViewVisibility(R.id.action, View.GONE)
                views.setViewVisibility(R.id.hint, View.VISIBLE)
                views.setTextViewText(R.id.hint, context.getString(R.string.widget_signed_out))
                return views
            }

            val since = glance.runningSince
            val running = glance.state == TimerGlance.State.RUNNING && since != null
            val todayFrom = glance.todayCountingFrom(now)

            // Title
            views.setTextViewText(
                R.id.title,
                when {
                    running -> glance.label ?: context.getString(R.string.tracking)
                    glance.state == TimerGlance.State.ELSEWHERE -> context.getString(R.string.widget_elsewhere)
                    else -> context.getString(R.string.app_name)
                },
            )
            views.setViewVisibility(R.id.dot, if (running) View.VISIBLE else View.GONE)
            // Mint while running, as on the desktop's compact bar.
            if (running) views.setInt(R.id.dot, "setColorFilter", context.getColor(R.color.mint))

            // The clock is Sun while it counts, soft otherwise.
            val clockColour = context.getColor(if (running) R.color.sun else R.color.ink_soft)
            views.setTextColor(R.id.main_clock, clockColour)
            views.setTextColor(R.id.main_static, clockColour)

            // The big clock: this phone's run, or else today's total.
            val bigFrom = if (running) since else todayFrom
            if (bigFrom != null) {
                views.setChronometer(R.id.main_clock, base(bigFrom, now), null, true)
                views.setViewVisibility(R.id.main_clock, View.VISIBLE)
                views.setViewVisibility(R.id.main_static, View.GONE)
            } else {
                views.setChronometer(R.id.main_clock, SystemClock.elapsedRealtime(), null, false)
                views.setViewVisibility(R.id.main_clock, View.GONE)
                views.setViewVisibility(R.id.main_static, View.VISIBLE)
                views.setTextViewText(R.id.main_static, DurationFormat.clock(glance.todaySeconds(now)))
            }

            // The caption: today's total under a running clock.
            views.setViewVisibility(R.id.caption, View.VISIBLE)
            if (running && todayFrom != null) {
                views.setChronometer(R.id.caption_clock, base(todayFrom, now), null, true)
                views.setViewVisibility(R.id.caption_clock, View.VISIBLE)
                views.setViewVisibility(R.id.caption_static, View.GONE)
            } else {
                views.setChronometer(R.id.caption_clock, SystemClock.elapsedRealtime(), null, false)
                views.setViewVisibility(R.id.caption_clock, View.GONE)
                views.setViewVisibility(R.id.caption_static, if (running) View.VISIBLE else View.GONE)
                views.setTextViewText(R.id.caption_static, DurationFormat.clock(glance.todaySeconds(now)))
            }

            // Stop, Start, or a hint to open the app.
            when {
                running -> {
                    views.setViewVisibility(R.id.action, View.VISIBLE)
                    views.setViewVisibility(R.id.hint, View.GONE)
                    views.setTextViewText(R.id.action, context.getString(R.string.stop))
                    views.setInt(R.id.action, "setBackgroundResource", R.drawable.widget_button_stop)
                    views.setTextColor(R.id.action, context.getColor(R.color.chalk))
                    views.setOnClickPendingIntent(
                        R.id.action, TimerActionReceiver.pendingIntent(context, TimerActionReceiver.STOP),
                    )
                }
                glance.state == TimerGlance.State.IDLE && glance.canResume -> {
                    views.setViewVisibility(R.id.action, View.VISIBLE)
                    views.setViewVisibility(R.id.hint, View.GONE)
                    views.setTextViewText(R.id.action, "▶  " + (glance.resumeLabel ?: context.getString(R.string.start)))
                    views.setInt(R.id.action, "setBackgroundResource", R.drawable.widget_button_start)
                    views.setTextColor(R.id.action, context.getColor(R.color.ink))
                    views.setOnClickPendingIntent(
                        R.id.action, TimerActionReceiver.pendingIntent(context, TimerActionReceiver.RESUME),
                    )
                }
                glance.state == TimerGlance.State.IDLE -> {
                    // Choosing a Project happens in the app; the widget opens it.
                    views.setViewVisibility(R.id.action, View.GONE)
                    views.setViewVisibility(R.id.hint, View.VISIBLE)
                    views.setTextViewText(R.id.hint, context.getString(R.string.widget_open_to_start))
                }
                else -> {
                    views.setViewVisibility(R.id.action, View.GONE)
                    views.setViewVisibility(R.id.hint, View.GONE)
                }
            }
            return views
        }

        /// A chronometer counts from a base on the time-since-boot clock.
        private fun base(from: Instant, now: Instant): Long =
            SystemClock.elapsedRealtime() - (now.toEpochMilli() - from.toEpochMilli())

        /// Today's total starts again when the organisation's day ends. A
        /// ten-minute window needs no permission (a plain inexact alarm
        /// could be an hour late), and the home screen is only seen with the
        /// phone awake, so it needn't go off while the phone dozes.
        private fun scheduleDayEndRedraw(context: Context, glance: TimerGlance?, now: Instant) {
            val alarms = context.getSystemService(AlarmManager::class.java)
            val redraw = dayEndRedraw(context)
            if (glance == null || !glance.dayEndsAt.isAfter(now)) {
                alarms.cancel(redraw)
                return
            }
            alarms.setWindow(AlarmManager.RTC, glance.dayEndsAt.toEpochMilli() + 1000, DAY_END_WINDOW_MILLIS, redraw)
        }

        private fun dayEndRedraw(context: Context): PendingIntent = PendingIntent.getBroadcast(
            context, 0,
            Intent(context, TimerWidget::class.java).setAction(REDRAW),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }
}
