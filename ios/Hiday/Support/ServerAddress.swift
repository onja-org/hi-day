import Foundation

/// Checks a server address typed on the sign-in screen. Plain http is only
/// allowed for this Mac or the local network, as on the desktop app.
enum ServerAddress {
    static func parse(_ text: String) -> URL? {
        var trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") { trimmed.removeLast() }
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              let host = url.host, !host.isEmpty
        else { return nil }
        if scheme == "https" { return url }
        if scheme == "http" && isLocal(host) { return url }
        return nil
    }

    private static func isLocal(_ host: String) -> Bool {
        let lower = host.lowercased()
        if ["localhost", "127.0.0.1", "::1"].contains(lower) { return true }
        if lower.hasSuffix(".local") { return true }
        let parts = lower.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4 else { return false }
        return parts[0] == 10
            || (parts[0] == 192 && parts[1] == 168)
            || (parts[0] == 172 && (16...31).contains(parts[1]))
    }
}
