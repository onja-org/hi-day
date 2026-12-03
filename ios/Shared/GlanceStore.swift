import Foundation

/// The App Group shared by the app and its widget extension. Both targets'
/// entitlements list it (project.yml).
enum AppGroup {
    static let identifier = "group.io.hiday.app"

    static var container: URL? {
        #if os(iOS)
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier)
        #else
        return nil
        #endif
    }
}

/// Where the app leaves its `TimerGlance` for the widget. Only the glance is
/// shared: the queue and the offline snapshot stay in the app's own folder,
/// so the extension never holds a credential or a waiting tap.
struct GlanceStore {
    let url: URL?

    static let shared = GlanceStore(url: AppGroup.container?.appendingPathComponent("timer-glance.json"))

    func load() -> TimerGlance? {
        guard let url, let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(TimerGlance.self, from: data)
    }

    func save(_ glance: TimerGlance) {
        guard let url, let data = try? JSONEncoder().encode(glance) else { return }
        try? data.write(to: url, options: .atomic)
    }

    /// At sign-out: the glance names this person's Project and hours.
    func clear() {
        guard let url else { return }
        try? FileManager.default.removeItem(at: url)
    }
}
