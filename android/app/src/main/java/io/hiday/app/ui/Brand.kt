package io.hiday.app.ui

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.view.WindowCompat
import io.hiday.app.R

// The desktop app's building blocks (desktop/src/renderer/styles.css),
// drawn in Compose: thick outlines, hard offset shadows, Sun for the one
// thing to press. Colours come from `Hiday.colours`, so each works light
// and dark.

/// A flat, offset shadow, the desktop's `box-shadow: 5px 5px 0 …`. Put it
/// before the background in the modifier chain.
fun Modifier.hardShadow(colour: Color, x: Dp, y: Dp, radius: Dp): Modifier = drawBehind {
    drawRoundRect(
        color = colour,
        topLeft = Offset(x.toPx(), y.toPx()),
        size = size,
        cornerRadius = CornerRadius(radius.toPx()),
    )
}

/// The system bars' icons: dark over Sun, and otherwise whatever reads on
/// the page.
@Composable
fun SystemBarIcons(statusBarOnSun: Boolean) {
    val view = LocalView.current
    val dark = Hiday.colours.isDark
    if (view.isInEditMode) return
    SideEffect {
        val activity = view.context.findActivity() ?: return@SideEffect
        WindowCompat.getInsetsController(activity.window, view).apply {
            isAppearanceLightStatusBars = statusBarOnSun || !dark
            isAppearanceLightNavigationBars = !dark
        }
    }
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

enum class ButtonKind {
    /// The one action a screen is for: Sun, in light and dark.
    Sun,
    Secondary,
    Ghost,
}

/// `.button`: full width, a 3dp outline, extra-bold label.
@Composable
fun HidayButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    kind: ButtonKind = ButtonKind.Sun,
    enabled: Boolean = true,
    content: (@Composable () -> Unit)? = null,
) {
    val colours = Hiday.colours
    val (fill, label, outline) = when (kind) {
        ButtonKind.Sun -> Triple(Sun, Ink, Ink)
        ButtonKind.Secondary -> Triple(colours.surface, colours.text, colours.outline)
        ButtonKind.Ghost -> Triple(Color.Transparent, colours.text, Color.Transparent)
    }
    Surface(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(14.dp),
        color = fill,
        contentColor = label,
        border = BorderStroke(3.dp, outline),
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .alpha(if (enabled) 1f else 0.5f),
    ) {
        Box(contentAlignment = Alignment.Center, modifier = Modifier.padding(horizontal = 14.dp, vertical = 11.dp)) {
            if (content != null) {
                content()
            } else {
                Text(text, color = label, fontWeight = FontWeight.ExtraBold, fontSize = 14.sp, textAlign = TextAlign.Center)
            }
        }
    }
}

/// `.banner`: a notice, Sun-tinted with an Ink outline (in dark, raised
/// Ink with a Sun outline).
@Composable
fun Banner(text: String, modifier: Modifier = Modifier) {
    val colours = Hiday.colours
    Text(
        text,
        modifier = modifier
            .fillMaxWidth()
            .background(colours.banner, RoundedCornerShape(14.dp))
            .border(2.dp, colours.bannerOutline, RoundedCornerShape(14.dp))
            .padding(horizontal = 12.dp, vertical = 10.dp),
        color = colours.bannerText,
        fontSize = 13.sp,
        fontWeight = FontWeight.SemiBold,
        lineHeight = 18.sp,
    )
}

/// `.search-field`: 44dp, a 3dp outline and a magnifier.
@Composable
fun SearchField(value: String, onValueChange: (String) -> Unit, placeholder: String, modifier: Modifier = Modifier) {
    val colours = Hiday.colours
    Row(
        modifier = modifier
            .fillMaxWidth()
            .height(44.dp)
            .background(colours.surface, RoundedCornerShape(14.dp))
            .border(3.dp, colours.outline, RoundedCornerShape(14.dp))
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(Icons.Filled.Search, contentDescription = null, tint = colours.text, modifier = Modifier.size(18.dp))
        Box(Modifier.weight(1f)) {
            val style = TextStyle(fontFamily = BodyFont, fontWeight = FontWeight.Medium, fontSize = 14.sp, color = colours.text)
            if (value.isEmpty()) Text(placeholder, style = style.copy(color = colours.muted))
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                singleLine = true,
                textStyle = style,
                cursorBrush = SolidColor(colours.text),
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

/// `.projects-heading`: small, extra-bold, uppercase and spaced out.
@Composable
fun SectionHeading(text: String, modifier: Modifier = Modifier) {
    Text(
        text.uppercase(),
        modifier = modifier.padding(start = 2.dp, top = 2.dp, bottom = 6.dp),
        color = Hiday.colours.text,
        fontSize = 12.sp,
        fontWeight = FontWeight.ExtraBold,
        letterSpacing = 1.sp,
    )
}

/// `.empty-text`: a quiet line where a list has nothing to show.
@Composable
fun EmptyText(text: String) {
    Text(
        text,
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 16.dp),
        color = Hiday.colours.muted,
        fontSize = 13.sp,
        textAlign = TextAlign.Center,
    )
}

/// The Hi Day mark on Sun.
@Composable
fun HidayMark(size: Dp) {
    Image(painterResource(R.drawable.hiday_mark), contentDescription = null, modifier = Modifier.size(size))
}

/// The desktop's prompts (`.close-prompt-card`): a card with a thick
/// outline and a flat shadow under it, the mark, a display title and
/// full-width buttons stacked beneath.
@Composable
fun HidayDialog(
    title: String,
    message: String?,
    onDismiss: () -> Unit,
    actions: @Composable ColumnScope.() -> Unit,
) {
    val colours = Hiday.colours
    // The dialog is its own window: it needs the page's colours as well.
    val card = if (colours.isDark) colours.surface else Chalk
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            modifier = Modifier
                .padding(16.dp)
                .widthIn(max = 340.dp)
                .fillMaxWidth()
                .hardShadow(colours.outline, 0.dp, 6.dp, 18.dp)
                .background(card, RoundedCornerShape(18.dp))
                .border(3.dp, colours.outline, RoundedCornerShape(18.dp))
                .padding(18.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            HidayMark(44.dp)
            Text(title, style = MaterialTheme.typography.titleLarge, color = colours.text, textAlign = TextAlign.Center)
            if (message != null) {
                Text(message, color = colours.muted, fontSize = 14.sp, lineHeight = 20.sp, textAlign = TextAlign.Center)
            }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                content = actions,
            )
        }
    }
}
