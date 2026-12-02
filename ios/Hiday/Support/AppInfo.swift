import Foundation
import UIKit

/// Facts about this build and this phone that the server is told about.
enum AppInfo {
    /// The server a fresh install signs in to (`HidayDefaultServerURL` in
    /// Info.plist: localhost for Debug, production for Release).
    static var defaultServerURL: String {
        let configured = Bundle.main.object(forInfoDictionaryKey: "HidayDefaultServerURL") as? String
        if let configured, !configured.isEmpty { return configured }
        return "https://api.hiday.io"
    }

    static var version: String {
        let short = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
        return "\(short) (\(build))"
    }

    @MainActor static var osVersion: String {
        "iOS \(UIDevice.current.systemVersion)"
    }

    /// What the Devices page calls this phone. iOS 16+ only reveals the
    /// generic model name ("iPhone") without a special entitlement.
    @MainActor static var deviceName: String {
        UIDevice.current.name
    }
}
