package io.hiday.app

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import io.hiday.app.signin.SignInScreen
import io.hiday.app.ui.HidayTheme
import io.hiday.app.ui.TimerScreen

class MainActivity : ComponentActivity() {
    private val app get() = application as HidayApp

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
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
