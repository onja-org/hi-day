package io.hiday.app.support

import android.os.Build
import io.hiday.app.BuildConfig

object AppInfo {
    val version: String get() = BuildConfig.VERSION_NAME

    /// The hiday cloud; a self-hosted server is typed on the sign-in screen.
    const val DEFAULT_SERVER_URL = "https://api.hiday.io"

    val osVersion: String get() = "Android ${Build.VERSION.RELEASE}"

    /// What the Devices page lists this phone as.
    val deviceName: String
        get() {
            val maker = Build.MANUFACTURER.orEmpty().replaceFirstChar { it.uppercase() }
            val model = Build.MODEL.orEmpty()
            return if (model.startsWith(maker, ignoreCase = true)) model else "$maker $model".trim()
        }
}
