package io.hiday.app.support

import android.os.Build
import io.hiday.app.BuildConfig

object AppInfo {
    val version: String get() = BuildConfig.VERSION_NAME

    /// The hiday cloud in a release build, this computer's backend in a
    /// debug one; a self-hosted server is typed on the sign-in screen.
    val DEFAULT_SERVER_URL: String get() = BuildConfig.DEFAULT_SERVER_URL

    val osVersion: String get() = "Android ${Build.VERSION.RELEASE}"

    /// What the Devices page lists this phone as.
    val deviceName: String
        get() {
            val maker = Build.MANUFACTURER.orEmpty().replaceFirstChar { it.uppercase() }
            val model = Build.MODEL.orEmpty()
            return if (model.startsWith(maker, ignoreCase = true)) model else "$maker $model".trim()
        }
}
