import UIKit
import UserNotifications

/// What a Start or Stop tapped on the Lock Screen, the Dynamic Island or a
/// widget did, for someone who isn't looking at the app — the desktop's
/// notice after its tray menu's Start/Stop (`window:timerNotice` in
/// desktop/src/main/main.ts), word for word. Quiet: no sound.
enum TimerNotices {
    private static let identifier = "timer-notice"

    @MainActor
    static func post(started: Bool, projectName: String?) {
        // On screen, the timer card already says so.
        guard UIApplication.shared.applicationState != .active else { return }

        let content = UNMutableNotificationContent()
        content.title = "hi day"
        let name = projectName.map { " for \($0)" } ?? ""
        content.body = "\(started ? "Started" : "Stopped") timer\(name)"
        // Replaces rather than stacks, as the desktop's does.
        let center = UNUserNotificationCenter.current()
        center.removeDeliveredNotifications(withIdentifiers: [identifier])
        center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil), withCompletionHandler: nil)
    }
}
