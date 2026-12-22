package io.hiday.app.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import io.hiday.app.R

/// The brand guide's palette, the same values as the desktop app's
/// `styles.css` and the web's `globals.css`. Pairing rule: Ink text on
/// every bright; Chalk text only on Ink and Volt.
val Ink = Color(0xFF121117)
val InkRaised = Color(0xFF1E1C25)
val InkSoft = Color(0xFFC9C6D1)
val InkMuted = Color(0xFF4A4852)
val Chalk = Color(0xFFF8F6F1)
val Sun = Color(0xFFFFC72C)
val SunTint = Color(0xFFFFF0C4)
val Volt = Color(0xFF3D5AFE)
val Mint = Color(0xFF2BD99F)
val Punch = Color(0xFFFF4F33)
val Danger = Color(0xFFB42318)
val Paper = Color.White

/// One step up from InkRaised: the desktop's hover shade on its timer card.
private val InkRaisedHigher = Color(0xFF2A2733)

/// The three brand faces, bundled as variable fonts (converted from the
/// same files as `frontend/src/app/fonts`). Each weight is its own
/// instance: without the variation setting every weight draws the default.
@OptIn(ExperimentalTextApi::class)
private fun variable(resource: Int, vararg weights: Int, extra: Array<FontVariation.Setting> = emptyArray()) =
    FontFamily(
        weights.map { weight ->
            Font(
                resource,
                FontWeight(weight),
                variationSettings = FontVariation.Settings(FontVariation.weight(weight), *extra),
            )
        },
    )

/// Bricolage Grotesque: titles. Its optical size is set for headings, as
/// a browser's automatic optical sizing would at these sizes.
@OptIn(ExperimentalTextApi::class)
val DisplayFont = variable(R.font.bricolage_grotesque, 800, extra = arrayOf(FontVariation.Setting("opsz", 24f)))

/// Figtree: everything people read.
val BodyFont = variable(R.font.figtree, 400, 500, 600, 700, 800)

/// JetBrains Mono: clocks and totals.
val DataFont = variable(R.font.jetbrains_mono, 500, 700)

/// Digits that don't shift as a clock ticks.
val Tabular = TextStyle(fontFeatureSettings = "tnum")

private val BodyText = TextStyle(fontFamily = BodyFont)
private val TitleText = TextStyle(fontFamily = DisplayFont, fontWeight = FontWeight.ExtraBold)

private val HidayTypography = Typography(
    headlineMedium = TitleText.copy(fontSize = 24.sp),
    titleLarge = TitleText.copy(fontSize = 22.sp),
    bodyLarge = BodyText.copy(fontSize = 16.sp, lineHeight = 22.sp),
    bodyMedium = BodyText.copy(fontSize = 14.sp, lineHeight = 20.sp),
    labelLarge = BodyText.copy(fontWeight = FontWeight.ExtraBold, fontSize = 14.sp),
)

/// What each part of a screen is painted with. Light is the desktop app
/// exactly. Dark keeps its shapes and its Sun, and turns the page to Ink:
/// outlines and text go light, and what the desktop marks with an Ink
/// outline on Sun tint is marked with a Sun outline instead.
@Immutable
data class HidayColours(
    val isDark: Boolean,
    /// Behind everything.
    val page: Color,
    /// Rows, fields, menus, the status bar, dialogs.
    val surface: Color,
    val text: Color,
    val muted: Color,
    /// The thick outlines, and the rules under the title bar and over the
    /// status bar.
    val outline: Color,
    /// The timer card, and the boxes inside it.
    val card: Color,
    val cardRaised: Color,
    /// The current Project's row and the chosen Task.
    val current: Color,
    val currentOutline: Color,
    val currentText: Color,
    /// Notices.
    val banner: Color,
    val bannerOutline: Color,
    val bannerText: Color,
    val error: Color,
)

private val LightColours = HidayColours(
    isDark = false,
    page = Chalk, surface = Paper, text = Ink, muted = InkMuted, outline = Ink,
    card = Ink, cardRaised = InkRaised,
    current = SunTint, currentOutline = Ink, currentText = Ink,
    banner = SunTint, bannerOutline = Ink, bannerText = Ink,
    error = Danger,
)

private val DarkColours = HidayColours(
    isDark = true,
    page = Ink, surface = InkRaised, text = Chalk, muted = InkSoft, outline = InkSoft,
    card = InkRaised, cardRaised = InkRaisedHigher,
    current = InkRaisedHigher, currentOutline = Sun, currentText = Chalk,
    banner = InkRaised, bannerOutline = Sun, bannerText = Chalk,
    // Danger red is too dark to read on Ink.
    error = Punch,
)

private val LocalHidayColours = staticCompositionLocalOf { LightColours }

object Hiday {
    val colours: HidayColours
        @Composable @ReadOnlyComposable get() = LocalHidayColours.current
}

/// Follows the phone's dark mode.
@Composable
fun HidayTheme(content: @Composable () -> Unit) {
    val colours = if (isSystemInDarkTheme()) DarkColours else LightColours
    val scheme = if (colours.isDark) {
        darkColorScheme(
            primary = Sun, onPrimary = Ink, secondary = Sun, onSecondary = Ink,
            background = colours.page, onBackground = colours.text,
            surface = colours.surface, onSurface = colours.text,
            surfaceVariant = colours.surface, onSurfaceVariant = colours.muted,
            error = colours.error,
        )
    } else {
        lightColorScheme(
            primary = Volt, onPrimary = Chalk, secondary = Sun, onSecondary = Ink,
            background = colours.page, onBackground = colours.text,
            surface = colours.surface, onSurface = colours.text,
            surfaceVariant = colours.surface, onSurfaceVariant = colours.muted,
            error = colours.error,
        )
    }
    CompositionLocalProvider(LocalHidayColours provides colours) {
        MaterialTheme(colorScheme = scheme, typography = HidayTypography) {
            CompositionLocalProvider(LocalContentColor provides colours.text, content = content)
        }
    }
}
