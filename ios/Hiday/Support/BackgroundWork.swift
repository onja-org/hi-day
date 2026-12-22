import UIKit

/// Asks iOS for a little time to finish `work` if the app leaves the screen
/// meanwhile — so a stop tapped just before locking the phone still gets
/// sent. If iOS takes the time back first, the tap is safe in the queue and
/// goes out the next time the app opens.
enum BackgroundWork {
    private final class Token {
        var id: UIBackgroundTaskIdentifier = .invalid
    }

    @MainActor
    static func run(_ work: @escaping @MainActor () async -> Void) async {
        let token = Token()
        token.id = UIApplication.shared.beginBackgroundTask(withName: "hiday-timer-sync") {
            UIApplication.shared.endBackgroundTask(token.id)
            token.id = .invalid
        }
        await work()
        if token.id != .invalid {
            UIApplication.shared.endBackgroundTask(token.id)
            token.id = .invalid
        }
    }
}
