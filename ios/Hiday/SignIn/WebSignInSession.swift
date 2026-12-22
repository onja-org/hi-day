import AuthenticationServices
import UIKit

/// Shows the web app's "link this device" page in a secure in-app browser.
/// It shares Safari's cookies, so someone already logged in to hiday in
/// Safari only has to confirm. The page never redirects back to the app:
/// the app learns of the approval by polling, then closes the browser.
@MainActor
final class WebSignInSession: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    /// Bumped whenever a browser is opened or closed on purpose, so a late
    /// completion from an earlier one is ignored.
    private var generation = 0

    /// `onDismissed` runs when the person closes the browser themselves.
    func open(_ url: URL, onDismissed: @escaping @MainActor () -> Void) {
        close()
        generation += 1
        let mine = generation
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "hiday") { [weak self] _, _ in
            Task { @MainActor in
                // Only the session still on screen reports a dismissal; one
                // closed through `close()` was already forgotten.
                guard let self, self.generation == mine else { return }
                self.session = nil
                onDismissed()
            }
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = false
        self.session = session
        session.start()
    }

    /// Closes the browser without reporting it as dismissed by the person.
    func close() {
        generation += 1
        guard let session else { return }
        self.session = nil
        session.cancel()
    }

    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            let windows = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .flatMap(\.windows)
            return windows.first(where: \.isKeyWindow) ?? windows.first ?? ASPresentationAnchor()
        }
    }
}
