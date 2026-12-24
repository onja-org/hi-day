import Foundation

/// Links into the web app. Each says it came from this app, and the web app
/// then hides billing for that browser session: Apple doesn't let an app lead
/// people to a payment outside In-App Purchase. Open every web page through
/// here. The web's half is `frontend/src/lib/iosAppSession.ts`.
enum WebAppLink {
    /// A page of the web app at `base`, such as "/dashboard".
    static func page(_ path: String, of base: URL) -> URL? {
        let address = base.absoluteString
        let trimmed = address.hasSuffix("/") ? String(address.dropLast()) : address
        return URL(string: trimmed + path).map(fromApp)
    }

    static func fromApp(_ url: URL) -> URL {
        // Not `appending(queryItems:)`: it decodes a "%2B" already in the
        // query, which would change a sign-in code.
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        parts.percentEncodedQuery = [parts.percentEncodedQuery, "source=ios-app"]
            .compactMap { $0 }
            .joined(separator: "&")
        return parts.url ?? url
    }
}
