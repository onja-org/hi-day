package io.hiday.app.location

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.CancellationSignal
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import io.hiday.app.net.LocationFix
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Duration
import java.time.Instant
import kotlin.coroutines.resume

/// The phone's location services, used only at the moment a timer is
/// started or stopped (ADR-0042). It asks for "while using the app"
/// location only: no background location, no tracking between taps. It uses
/// the platform's own location, not Play Services, so it works on phones
/// without them.
class PhoneLocator(
    private val context: Context,
    /// Whether one of hiday's screens is showing.
    private val isOnScreen: () -> Boolean,
) : Locating {
    private val manager get() = context.getSystemService(LocationManager::class.java)
    private var lastFix: LocationFix? = null
    private var lastFixAt: Instant = Instant.MIN

    companion object {
        /// A fix this recent and this good is reused rather than asked for again.
        private val REUSE_WITHIN: Duration = Duration.ofSeconds(30)
        private const val REUSE_IF_WITHIN_METERS = 100.0

        private const val PREFS = "hiday-location"
        private const val ASKED = "asked"

        /// The permission prompt can't say "denied" apart from "never
        /// asked", so the screen records that it asked.
        fun markAsked(context: Context) =
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(ASKED, true).apply()

        fun wasAsked(context: Context): Boolean =
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(ASKED, false)
    }

    override val isAuthorized: Boolean
        get() = granted(Manifest.permission.ACCESS_FINE_LOCATION) || granted(Manifest.permission.ACCESS_COARSE_LOCATION)

    override val isDenied: Boolean get() = !isAuthorized && wasAsked(context)

    override val canLocateNow: Boolean get() = isAuthorized && isOnScreen()

    private fun granted(permission: String) =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    @SuppressLint("MissingPermission") // checked by canLocateNow
    override suspend fun currentFix(timeout: Duration): LocationFix? {
        if (!canLocateNow) return null
        lastFix?.let { fix ->
            if (Duration.between(lastFixAt, Instant.now()) < REUSE_WITHIN && fix.accuracyMeters <= REUSE_IF_WITHIN_METERS) {
                return fix
            }
        }
        val provider = provider() ?: return null
        val location = withTimeoutOrNull(timeout.toMillis()) {
            suspendCancellableCoroutine<Location?> { continuation ->
                val cancel = CancellationSignal()
                continuation.invokeOnCancellation { cancel.cancel() }
                LocationManagerCompat.getCurrentLocation(
                    manager, provider, cancel, ContextCompat.getMainExecutor(context),
                ) { location -> if (continuation.isActive) continuation.resume(location) }
            }
        } ?: return null
        val fix = LocationFix.usable(
            location.latitude, location.longitude,
            if (location.hasAccuracy()) location.accuracy.toDouble() else -1.0,
        ) ?: return null
        lastFix = fix
        lastFixAt = Instant.now()
        return fix
    }

    /// The fused provider where the phone has one (Android 12+), else
    /// whichever of GPS and network is on. Approximate location only allows
    /// network.
    private fun provider(): String? {
        val manager = manager
        if (!LocationManagerCompat.isLocationEnabled(manager)) return null
        val fine = granted(Manifest.permission.ACCESS_FINE_LOCATION)
        if (Build.VERSION.SDK_INT >= 31 && manager.hasProvider(LocationManager.FUSED_PROVIDER)) {
            return LocationManager.FUSED_PROVIDER
        }
        return when {
            fine && manager.isProviderEnabled(LocationManager.GPS_PROVIDER) -> LocationManager.GPS_PROVIDER
            manager.isProviderEnabled(LocationManager.NETWORK_PROVIDER) -> LocationManager.NETWORK_PROVIDER
            fine && manager.isProviderEnabled(LocationManager.GPS_PROVIDER) -> LocationManager.GPS_PROVIDER
            else -> null
        }
    }
}
