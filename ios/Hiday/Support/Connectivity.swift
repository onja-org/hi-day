import Network

/// Calls `onReconnect` when the phone gets a connection back, so waiting
/// taps go out at once instead of at the next 15-second poll.
@MainActor
final class Connectivity {
    private let monitor = NWPathMonitor()
    private var wasConnected = true

    func start(onReconnect: @escaping @MainActor () -> Void) {
        monitor.pathUpdateHandler = { [weak self] path in
            let connected = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self else { return }
                if connected && !self.wasConnected { onReconnect() }
                self.wasConnected = connected
            }
        }
        monitor.start(queue: DispatchQueue(label: "io.hiday.connectivity"))
    }

    func stop() {
        monitor.cancel()
    }
}
