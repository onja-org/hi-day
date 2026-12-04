package io.hiday.app.location

import io.hiday.app.net.LocationFix
import java.time.Duration

/// What the timer model needs from the phone's location services. The app
/// uses `PhoneLocator`; tests use a fake.
interface Locating {
    /// The person has let hiday use location while it's open.
    val isAuthorized: Boolean

    /// The person was asked and said no.
    val isDenied: Boolean

    /// A fix can be taken now: allowed, and hiday is on screen. Android only
    /// gives "while using the app" location to an app that is, so a tap from
    /// the notification or the widget goes without one rather than waiting
    /// for a fix that won't come.
    val canLocateNow: Boolean

    /// One fix, or null if none came within `timeout` or location is off.
    suspend fun currentFix(timeout: Duration): LocationFix?
}

object NoLocator : Locating {
    override val isAuthorized = false
    override val isDenied = false
    override val canLocateNow = false
    override suspend fun currentFix(timeout: Duration): LocationFix? = null
}
