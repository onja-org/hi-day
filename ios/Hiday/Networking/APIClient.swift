import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking // Linux, where the compile check runs
#endif

enum APIError: LocalizedError, Equatable {
    /// The request never reached the server (offline, timed out, DNS, TLS).
    case unreachable
    /// The device session is gone — revoked by an admin, or signed out elsewhere.
    case signedOut(String)
    /// The server answered and refused.
    case refused(status: Int, message: String)
    /// The server accepted the request (2xx) but its reply couldn't be read.
    case unreadableSuccess
    case unreadableResponse

    var errorDescription: String? {
        switch self {
        case .unreachable:
            return "hiday can't be reached. Check your connection and try again."
        case .signedOut(let message):
            return message
        case .refused(_, let message):
            return message
        case .unreadableSuccess, .unreadableResponse:
            return "Something went wrong. Please try again."
        }
    }
}

enum ISO8601 {
    private static let withFraction: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let plain: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    static func parse(_ text: String) -> Date? {
        withFraction.date(from: text) ?? plain.date(from: text)
    }

    static func string(_ date: Date) -> String {
        withFraction.string(from: date)
    }
}

/// Talks to the backend as a paired device: a bearer device token on every
/// `/device/*` call, the organisation implied by the token.
struct APIClient {
    let baseURL: URL
    var deviceToken: String?
    /// How a request reaches the server. Tests swap it for one that never
    /// touches the network.
    var load: Load = APIClient.overNetwork

    typealias Load = @Sendable (URLRequest) async throws -> (Data, URLResponse)
    static let overNetwork: Load = { try await URLSession.shared.data(for: $0) }

    /// Long enough for a slow mobile network, short enough that a dead one
    /// is reported while the person is still looking at the screen.
    static let timeout: TimeInterval = 15
    /// Shorter for timer actions: the offline queue already holds them, so
    /// waiting longer only delays telling the person it's saved offline.
    static let timerTimeout: TimeInterval = 8

    static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let text = try container.decode(String.self)
            guard let date = ISO8601.parse(text) else {
                throw DecodingError.dataCorruptedError(
                    in: container, debugDescription: "Not an ISO 8601 date: \(text)")
            }
            return date
        }
        return decoder
    }()

    // MARK: Pairing (ADR-0009) — no credentials yet

    func startPairing(fingerprint: String, osVersion: String, deviceName: String) async throws -> PairingStarted {
        try await send("POST", "/device-pairing", body: [
            "deviceFingerprint": fingerprint,
            "platform": "ios",
            "osVersion": osVersion,
            "hostname": deviceName,
            "appVersion": AppInfo.version,
        ])
    }

    func pairingStatus(code: String) async throws -> PairingStatus {
        let escaped = code.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? code
        return try await send("GET", "/device-pairing/\(escaped)/status")
    }

    // MARK: Session

    func heartbeat() async throws {
        let _: Empty = try await send("POST", "/devices/heartbeat", body: ["appVersion": AppInfo.version])
    }

    func logout() async throws {
        let _: Empty = try await send("POST", "/devices/logout", body: [:])
    }

    // MARK: Settings

    func projectsSetting() async throws -> ProjectsSetting {
        try await send("GET", "/device/projects-setting")
    }

    func idlePolicy() async throws -> IdlePolicy {
        try await send("GET", "/device/idle-policy")
    }

    func captureSettings() async throws -> CaptureSettings {
        try await send("GET", "/device/capture-settings")
    }

    func disclosure() async throws -> Disclosure {
        try await send("GET", "/device/disclosure")
    }

    // MARK: Projects

    func projects() async throws -> [Project] {
        try await send("GET", "/device/projects")
    }

    func tasks(projectId: String) async throws -> [ProjectTask] {
        let response: TasksResponse = try await send("GET", "/device/projects/\(projectId)/tasks")
        return response.tasks
    }

    // MARK: Timer

    func current() async throws -> CurrentTimer {
        try await send("GET", "/device/time-entries/current")
    }

    /// `opId` makes a retried start land on the entry it already wrote
    /// instead of starting a second one. `startedAt` is only for a start
    /// replayed later from the offline queue; omitted, the server's clock
    /// decides.
    func start(
        projectId: String?, taskId: String?, startedAt: Date?, opId: String, location: LocationFix?
    ) async throws -> TimeEntry {
        var body: [String: Any] = ["opId": opId]
        if let location { body["location"] = Self.json(location) }
        if let taskId { body["taskId"] = taskId }
        if let startedAt { body["startedAt"] = ISO8601.string(startedAt) }
        let path = projectId.map { "/device/projects/\($0)/time-entries/start" } ?? "/device/time-entries/start"
        return try await send("POST", path, body: body, timeout: Self.timerTimeout)
    }

    /// Without `entryId` the server stops whatever this device has running.
    func stop(entryId: String?, endedAt: Date?, opId: String, location: LocationFix?) async throws -> TimeEntry {
        var body: [String: Any] = ["opId": opId]
        if let location { body["location"] = Self.json(location) }
        if let entryId { body["entryId"] = entryId }
        if let endedAt { body["endedAt"] = ISO8601.string(endedAt) }
        return try await send("POST", "/device/time-entries/stop", body: body, timeout: Self.timerTimeout)
    }

    private static func json(_ fix: LocationFix) -> [String: Double] {
        ["latitude": fix.latitude, "longitude": fix.longitude, "accuracyMeters": fix.accuracyMeters]
    }

    /// Empty while the organisation has location tracking off.
    func jobSites() async throws -> [JobSite] {
        try await send("GET", "/device/job-sites")
    }

    func totals(from: Date, to: Date) async throws -> CompletedTotals {
        try await send("GET", "/device/time-entries/totals", query: window(from, to))
    }

    func entries(from: Date, to: Date) async throws -> [TimesheetEntry] {
        try await send("GET", "/device/time-entries", query: window(from, to))
    }

    private func window(_ from: Date, _ to: Date) -> [URLQueryItem] {
        [URLQueryItem(name: "from", value: ISO8601.string(from)),
         URLQueryItem(name: "to", value: ISO8601.string(to))]
    }

    // MARK: Transport

    private func send<T: Decodable>(
        _ method: String,
        _ path: String,
        query: [URLQueryItem] = [],
        body: [String: Any]? = nil,
        timeout: TimeInterval = APIClient.timeout
    ) async throws -> T {
        var base = baseURL.absoluteString
        while base.hasSuffix("/") { base.removeLast() }
        guard var components = URLComponents(string: base + path) else { throw APIError.unreadableResponse }
        if !query.isEmpty { components.queryItems = query }
        guard let url = components.url else { throw APIError.unreadableResponse }

        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let deviceToken {
            request.setValue("Bearer \(deviceToken)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await load(request)
        } catch {
            throw APIError.unreachable
        }
        guard let http = response as? HTTPURLResponse else { throw APIError.unreadableResponse }

        if (200..<300).contains(http.statusCode) {
            if T.self == Empty.self { return Empty() as! T }
            do {
                return try Self.decoder.decode(T.self, from: data)
            } catch {
                throw APIError.unreadableSuccess
            }
        }

        let message = (try? Self.decoder.decode(ErrorBody.self, from: data))?.message
        // DeviceSessionGuard answers 401 only for a missing, expired or
        // revoked session — never for a validation error — so it is safe to
        // sign out locally on it.
        if http.statusCode == 401 {
            throw APIError.signedOut(message ?? "You've been signed out. Please log in again.")
        }
        throw APIError.refused(
            status: http.statusCode,
            message: message ?? "Something went wrong. Please try again.")
    }
}
