import CoreLocation
import Foundation

/// The phone's location services, used only at the moment a timer is
/// started or stopped (ADR-0042). "While Using the App" is all it ever asks
/// for: no background location, no tracking in between taps.
@MainActor
final class PhoneLocator: NSObject, Locating {
    private let manager = CLLocationManager()
    private var waiting: [UUID: CheckedContinuation<LocationFix?, Never>] = [:]
    private(set) var lastFix: LocationFix?
    private var lastFixAt: Date = .distantPast

    /// A fix this recent and this good is reused rather than asked for again.
    private static let reuseWithin: TimeInterval = 30
    private static let reuseIfWithinMeters: Double = 100

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyNearestTenMeters
    }

    var isAuthorized: Bool {
        switch manager.authorizationStatus {
        case .authorizedWhenInUse, .authorizedAlways: return true
        default: return false
        }
    }

    var isDenied: Bool {
        switch manager.authorizationStatus {
        case .denied, .restricted: return true
        default: return false
        }
    }

    func requestPermission() {
        guard manager.authorizationStatus == .notDetermined else { return }
        manager.requestWhenInUseAuthorization()
    }

    func currentFix(timeout: TimeInterval) async -> LocationFix? {
        guard isAuthorized else { return nil }
        if let lastFix,
           Date.now.timeIntervalSince(lastFixAt) < Self.reuseWithin,
           lastFix.accuracyMeters <= Self.reuseIfWithinMeters {
            return lastFix
        }
        let id = UUID()
        return await withCheckedContinuation { continuation in
            // Before Swift 6 this closure isn't on the main actor, so hop
            // back to it before touching `waiting` or the manager.
            Task { @MainActor [weak self] in
                guard let self else { return continuation.resume(returning: nil) }
                self.waiting[id] = continuation
                self.manager.requestLocation()
                self.giveUp(on: id, after: timeout)
            }
        }
    }

    private func giveUp(on id: UUID, after timeout: TimeInterval) {
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(timeout))
            self?.finish(id, with: nil)
        }
    }

    private func finish(_ id: UUID, with fix: LocationFix?) {
        waiting.removeValue(forKey: id)?.resume(returning: fix)
    }

    private func finishAll(with fix: LocationFix?) {
        for id in Array(waiting.keys) { finish(id, with: fix) }
    }
}

extension PhoneLocator: CLLocationManagerDelegate {
    // The manager was made on the main thread, so it calls back there.
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last else { return }
        let fix = LocationFix.usable(
            latitude: location.coordinate.latitude,
            longitude: location.coordinate.longitude,
            accuracyMeters: location.horizontalAccuracy)
        let at = location.timestamp
        MainActor.assumeIsolated {
            if let fix {
                lastFix = fix
                lastFixAt = at
            }
            finishAll(with: fix)
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        MainActor.assumeIsolated { finishAll(with: nil) }
    }
}
