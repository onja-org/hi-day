import Foundation
import Observation

/// Signs in by device pairing (ADR-0009), the same way the desktop app does:
/// ask the server for a pairing code, have the person approve it in the web
/// app, and poll until the server hands over this phone's device token. The
/// phone never sees the password or the two-step code.
@MainActor
@Observable
final class SignInModel {
    enum Phase: Equatable {
        case idle
        case starting
        case waitingForApproval
        case failed(String)
    }

    private(set) var phase: Phase = .idle
    var serverText: String

    private let browser = WebSignInSession()
    private var pollTask: Task<Void, Never>?

    /// The server allows 40 status checks a minute; this stays well under.
    private static let pollInterval: Duration = .seconds(2)

    init() {
        serverText = SessionStore.lastServerURL ?? AppInfo.defaultServerURL
    }

    var isWorking: Bool {
        phase == .starting || phase == .waitingForApproval
    }

    func signIn(into app: AppModel) {
        guard !isWorking else { return }
        guard let server = ServerAddress.parse(serverText) else {
            phase = .failed("Enter a server address starting with https://.")
            return
        }
        phase = .starting

        Task {
            let client = APIClient(baseURL: server)
            let started: PairingStarted
            do {
                started = try await client.startPairing(
                    fingerprint: SessionStore.deviceFingerprint,
                    osVersion: AppInfo.osVersion,
                    deviceName: AppInfo.deviceName)
            } catch {
                phase = .failed((error as? APIError)?.errorDescription ?? "Could not start signing in.")
                return
            }
            guard let approvalURL = URL(string: started.approvalUrl) else {
                phase = .failed("Could not start signing in.")
                return
            }

            phase = .waitingForApproval
            browser.open(WebAppLink.fromApp(approvalURL)) { [weak self] in
                self?.browserDismissed(client: client, code: started.code, app: app, server: server)
            }
            pollTask = Task { [weak self] in
                await self?.poll(client: client, code: started.code, app: app, server: server)
            }
        }
    }

    func cancel() {
        pollTask?.cancel()
        pollTask = nil
        browser.close()
        phase = .idle
    }

    /// Polls until the code is approved, expires, or polling is cancelled.
    private func poll(client: APIClient, code: String, app: AppModel, server: URL) async {
        while !Task.isCancelled {
            if await checkOnce(client: client, code: code, app: app, server: server) { return }
            try? await Task.sleep(for: Self.pollInterval)
        }
    }

    /// One status check. Returns true once there is nothing left to wait for.
    private func checkOnce(client: APIClient, code: String, app: AppModel, server: URL) async -> Bool {
        let status: PairingStatus
        do {
            status = try await client.pairingStatus(code: code)
        } catch {
            return false // a dropped request; the next check may get through
        }

        switch status.status {
        case "approved":
            guard let deviceId = status.deviceId,
                  let deviceToken = status.deviceToken,
                  let email = status.email,
                  let organisationName = status.organisationName
            else {
                finish(.failed("Could not finish signing in."))
                return true
            }
            finish(.idle)
            app.signedIn(StoredSession(
                serverURL: server,
                deviceId: deviceId,
                deviceToken: deviceToken,
                userId: status.userId,
                organisationId: status.organisationId,
                email: email,
                name: status.name ?? email,
                organisationName: organisationName))
            return true
        case "expired":
            finish(.failed("That sign-in link expired. Please try again."))
            return true
        default:
            return false
        }
    }

    /// The person closed the browser. They may have approved just before
    /// closing it, so check once more before giving up.
    private func browserDismissed(client: APIClient, code: String, app: AppModel, server: URL) {
        guard phase == .waitingForApproval else { return }
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            guard let self else { return }
            if await self.checkOnce(client: client, code: code, app: app, server: server) { return }
            if !Task.isCancelled { self.phase = .idle }
        }
    }

    private func finish(_ next: Phase) {
        pollTask?.cancel()
        pollTask = nil
        browser.close()
        phase = next
    }
}
