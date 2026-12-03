import Foundation
import Observation

/// Whether this phone is signed in, and as whom.
@MainActor
@Observable
final class AppModel {
    private(set) var session: StoredSession?
    /// Shown on the sign-in screen after being signed out remotely.
    var signedOutMessage: String?

    private static let launchedKey = "has-launched"

    init() {
        // Keychain items outlive deleting the app; UserDefaults don't. A
        // reinstall starts signed out rather than silently reusing a token
        // the person thought they had removed with the app.
        if !UserDefaults.standard.bool(forKey: Self.launchedKey) {
            SessionStore.clear()
            UserDefaults.standard.set(true, forKey: Self.launchedKey)
        }
        session = SessionStore.load()
    }

    func signedIn(_ session: StoredSession) {
        SessionStore.save(session)
        signedOutMessage = nil
        self.session = session
    }

    /// The person chose to sign out: tell the server (best effort), then forget.
    func signOut() async {
        if let session {
            let client = APIClient(baseURL: session.serverURL, deviceToken: session.deviceToken)
            try? await client.logout()
        }
        forget(message: nil)
    }

    /// The server no longer accepts this phone's token.
    func signedOutRemotely(message: String) {
        forget(message: message)
    }

    private func forget(message: String?) {
        SessionStore.clear()
        // The cache shows this person's projects and hours; the next person
        // to sign in here mustn't see them. Queued taps are kept: they are
        // owner-stamped hours that only this person's next login can send.
        FileSnapshotStore().clear()
        TimerReminders.cancelAll()
        JobSiteReminders.cancelAll()
        // The widget and the Lock Screen name this person's Project and hours.
        LiveSurfaces.clearAll()
        TimerHub.shared.forget()
        signedOutMessage = message
        session = nil
    }
}
