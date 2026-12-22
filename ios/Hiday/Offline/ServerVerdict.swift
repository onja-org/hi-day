import Foundation

/// What the server decided about a request — the desktop's `serverVerdict`
/// (ADR-0025), so a queued action leaves the queue for the same reasons on
/// both.
enum ServerVerdict: Equatable {
    /// It landed.
    case accepted
    /// Refused, and refused identically however many times it is asked.
    case rejected(String)
    /// Nothing was decided. `backOff` when the server answered and asked to
    /// be left alone (5xx, 429); not for a request that never reached it,
    /// where the next poll is the only way to notice the connection is back.
    case undecided(backOff: Bool)
    /// The session is gone; nothing can be decided until somebody logs in.
    case signedOut

    /// An allowlist, not "any 4xx": hiday is often self-hosted, and a proxy,
    /// WAF or captive portal on the way can answer anything. Mistaking one
    /// of those for a verdict loses somebody's hours; retrying a real one
    /// only drains the queue late.
    static let rejectionStatuses: Set<Int> = [400, 403, 404, 409, 410, 422]

    static func of(_ error: Error) -> ServerVerdict {
        guard let apiError = error as? APIError else { return .undecided(backOff: false) }
        switch apiError {
        case .unreachable:
            return .undecided(backOff: false)
        case .signedOut:
            return .signedOut
        case .refused(let status, let message):
            return rejectionStatuses.contains(status)
                ? .rejected(message)
                : .undecided(backOff: true)
        case .unreadableSuccess:
            // A 2xx: the server did it, we just can't read what it said.
            return .accepted
        case .unreadableResponse:
            return .undecided(backOff: false)
        }
    }
}
