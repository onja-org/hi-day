import SwiftUI

@main
@MainActor
struct HidayApp: App {
    @State private var app = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                // The brand is light: chalk surfaces and ink text, as on the
                // desktop app, which has no dark mode either.
                .preferredColorScheme(.light)
        }
    }
}

@MainActor
struct RootView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if let session = app.session {
            TimerScreen(session: session)
                // A new sign-in is a new screen, never the last one's state.
                .id(session.deviceToken)
        } else {
            SignInView()
        }
    }
}
