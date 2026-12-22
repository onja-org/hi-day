package io.hiday.app.signin

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.hiday.app.AppModel
import io.hiday.app.ui.Banner
import io.hiday.app.ui.ButtonKind
import io.hiday.app.ui.DataFont
import io.hiday.app.ui.Hiday
import io.hiday.app.ui.HidayButton
import io.hiday.app.ui.HidayMark
import io.hiday.app.ui.Ink
import io.hiday.app.ui.SystemBarIcons

/// The desktop's login view: the mark, "Hi there.", one Sun button, and
/// the self-hosted server tucked away beneath it.
@Composable
fun SignInScreen(app: AppModel, model: SignInModel) {
    val context = LocalContext.current
    var showsServer by remember { mutableStateOf(false) }
    val colours = Hiday.colours
    SystemBarIcons(statusBarOnSun = false)

    // Centred like the desktop's login view, and still scrollable when the
    // server field and the keyboard need more room than the screen has.
    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .background(colours.page)
            .safeDrawingPadding()
            .imePadding(),
    ) {
        Column(
            modifier = Modifier
                .verticalScroll(rememberScrollState())
                .fillMaxWidth()
                .heightIn(min = maxHeight)
                .padding(horizontal = 24.dp, vertical = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Column(
                modifier = Modifier.widthIn(max = 380.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                HidayMark(72.dp)
                Text("Hi there.", style = MaterialTheme.typography.headlineMedium, fontSize = 30.sp, color = colours.text)

                when (val phase = model.phase) {
                    SignInModel.Phase.WaitingForApproval -> {
                        Text(
                            "Approve this phone in the browser to finish signing in.",
                            color = colours.muted,
                            fontSize = 15.sp,
                            lineHeight = 22.sp,
                            textAlign = TextAlign.Center,
                        )
                        CircularProgressIndicator(color = colours.text, modifier = Modifier.padding(top = 12.dp))
                        HidayButton("Cancel", onClick = model::cancel, kind = ButtonKind.Ghost, modifier = Modifier.padding(top = 4.dp))
                    }
                    else -> {
                        Text(
                            "Sign in from your browser to link this phone.",
                            color = colours.muted,
                            fontSize = 15.sp,
                            lineHeight = 22.sp,
                            textAlign = TextAlign.Center,
                        )
                        app.signedOutMessage?.let { message -> Banner(message, Modifier.padding(top = 6.dp)) }
                        if (phase is SignInModel.Phase.Failed) {
                            Text(
                                phase.message,
                                color = colours.error,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                                textAlign = TextAlign.Center,
                            )
                        }
                        HidayButton(
                            "Log in",
                            onClick = { model.signIn(context) },
                            enabled = !model.isWorking,
                            modifier = Modifier.padding(top = 12.dp),
                        ) {
                            if (phase == SignInModel.Phase.Starting) {
                                CircularProgressIndicator(color = Ink, strokeWidth = 2.dp, modifier = Modifier.size(20.dp))
                            } else {
                                Text("Log in", color = Ink, fontWeight = FontWeight.ExtraBold, fontSize = 14.sp)
                            }
                        }
                    }
                }

                ServerChoice(
                    open = showsServer,
                    onToggle = { showsServer = !showsServer },
                    value = model.serverText,
                    onValueChange = { model.serverText = it },
                    enabled = !model.isWorking,
                )
            }
        }
    }
}

/// "Self-hosted? Change server", collapsed: the default address is right
/// for nearly everybody.
@Composable
private fun ServerChoice(open: Boolean, onToggle: () -> Unit, value: String, onValueChange: (String) -> Unit, enabled: Boolean) {
    val colours = Hiday.colours
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 18.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            "Self-hosted? Change server " + if (open) "▴" else "▾",
            modifier = Modifier
                .clickable(onClick = onToggle)
                .padding(8.dp),
            color = colours.muted,
            fontSize = 13.sp,
            fontWeight = FontWeight.Bold,
        )
        if (open) {
            Text(
                "Only if your company runs its own Hi Day. Otherwise leave this alone and just log in.",
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 8.dp, bottom = 6.dp),
                color = colours.muted,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
            )
            val shape = RoundedCornerShape(8.dp)
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                enabled = enabled,
                singleLine = true,
                textStyle = TextStyle(fontFamily = DataFont, fontWeight = FontWeight.Medium, fontSize = 14.sp, color = colours.text),
                cursorBrush = SolidColor(colours.text),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
                modifier = Modifier
                    .fillMaxWidth()
                    .alpha(if (enabled) 1f else 0.5f)
                    .background(colours.surface, shape)
                    .border(2.dp, colours.outline, shape)
                    .padding(horizontal = 12.dp, vertical = 12.dp),
                decorationBox = { field ->
                    if (value.isEmpty()) {
                        Text("https://api.example.com", fontFamily = DataFont, fontSize = 14.sp, color = colours.muted)
                    }
                    field()
                },
            )
        }
    }
}
