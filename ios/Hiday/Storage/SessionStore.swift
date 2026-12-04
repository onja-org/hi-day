import Foundation

/// Who this phone is signed in as, and where. Kept in the Keychain because
/// the device token is a long-lived credential.
struct StoredSession: Codable, Equatable {
    let serverURL: URL
    let deviceId: String
    let deviceToken: String
    let userId: String?
    let organisationId: String?
    let email: String
    let name: String
    let organisationName: String
}

extension StoredSession {
    /// Who queued actions and cached figures belong to: the person *and*
    /// the organisation, so neither reaches another person's timesheet or
    /// screen. Email only for a pairing that didn't return ids.
    var owner: String {
        if let userId, let organisationId {
            return "user:\(userId)|org:\(organisationId)"
        }
        return "email:\(email.lowercased())"
    }
}

enum SessionStore {
    private static let sessionKey = "session"
    private static let fingerprintKey = "device-fingerprint"
    private static let serverKey = "last-server-url"

    static func load() -> StoredSession? {
        guard let data = Keychain.read(sessionKey) else { return nil }
        return try? JSONDecoder().decode(StoredSession.self, from: data)
    }

    static func save(_ session: StoredSession) {
        guard let data = try? JSONEncoder().encode(session) else { return }
        Keychain.write(data, for: sessionKey)
        UserDefaults.standard.set(session.serverURL.absoluteString, forKey: serverKey)
    }

    static func clear() {
        Keychain.delete(sessionKey)
    }

    /// The server last signed in to, to prefill the sign-in screen.
    static var lastServerURL: String? {
        UserDefaults.standard.string(forKey: serverKey)
    }

    /// Identifies this phone to the server across sign-ins, so signing in
    /// again reuses its Device row instead of listing the phone twice. In
    /// the Keychain, so it also survives deleting and reinstalling the app.
    static var deviceFingerprint: String {
        if let data = Keychain.read(fingerprintKey), let existing = String(data: data, encoding: .utf8) {
            return existing
        }
        let created = "ios-" + UUID().uuidString.lowercased()
        Keychain.write(Data(created.utf8), for: fingerprintKey)
        return created
    }
}
