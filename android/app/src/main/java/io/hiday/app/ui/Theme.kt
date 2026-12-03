package io.hiday.app.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/// The hiday brand, from the web app's `globals.css`: Volt for anything
/// active, Ink for text, Chalk for the page.
private val Volt = Color(0xFF3D5AFE)
private val VoltLight = Color(0xFF8C9EFF)
private val Ink = Color(0xFF121117)
private val Chalk = Color(0xFFF8F6F1)
val Danger = Color(0xFFDC2626)
val Success = Color(0xFF16A34A)

@Composable
fun HidayTheme(content: @Composable () -> Unit) {
    val colours = if (isSystemInDarkTheme()) {
        darkColorScheme(primary = VoltLight, secondary = VoltLight, background = Ink, surface = Ink, error = Danger)
    } else {
        lightColorScheme(
            primary = Volt, secondary = Volt, background = Chalk, surface = Chalk,
            onBackground = Ink, onSurface = Ink, error = Danger,
        )
    }
    MaterialTheme(colorScheme = colours, content = content)
}
