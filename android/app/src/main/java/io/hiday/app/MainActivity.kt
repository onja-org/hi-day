package io.hiday.app

import android.os.Bundle
import android.graphics.Color
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import io.hiday.app.signin.SignInScreen
import io.hiday.app.ui.HidayTheme
import io.hiday.app.ui.TimerScreen

class MainActivity : ComponentActivity() {
    private val app get() = application as HidayApp

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Transparent bars; each screen picks their icons' colour for what
        // is drawn behind them (`SystemBarIcons`): dark over the Sun title
        // bar, and otherwise light or dark with the phone's mode.
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        setContent {
            HidayTheme {
                val session = app.appModel.session
                if (session == null) {
                    SignInScreen(app.appModel, app.signIn)
                } else {
                    TimerScreen(app.appModel, app.hub.model(session))
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        app.signIn.returnedFromBrowser()
    }
}
