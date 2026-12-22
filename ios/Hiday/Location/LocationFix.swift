import Foundation

/// Where the phone was at the moment a timer was started or stopped
/// (ADR-0042). Only ever taken at a tap — never tracked in between.
struct LocationFix: Codable, Equatable {
    var latitude: Double
    var longitude: Double
    var accuracyMeters: Double

    /// A fix the server can use, or nil. iOS reports an invalid one as a
    /// negative accuracy; one worse than a few kilometres says nothing.
    static func usable(latitude: Double, longitude: Double, accuracyMeters: Double) -> LocationFix? {
        guard latitude.isFinite, longitude.isFinite, accuracyMeters.isFinite,
              (-90...90).contains(latitude), (-180...180).contains(longitude),
              accuracyMeters >= 0, accuracyMeters <= 5000
        else { return nil }
        return LocationFix(latitude: latitude, longitude: longitude, accuracyMeters: accuracyMeters)
    }
}

/// A place the organisation works at — `GET /device/job-sites`.
struct JobSite: Codable, Equatable, Identifiable {
    let id: String
    let name: String
    let latitude: Double
    let longitude: Double
    let radiusMeters: Double
}

/// What the timer screen needs from the phone's location services. The app
/// uses `PhoneLocator`; tests use a fake.
@MainActor
protocol Locating: AnyObject {
    /// The person has let hiday use location while it's open.
    var isAuthorized: Bool { get }
    /// The person was asked and said no.
    var isDenied: Bool { get }
    /// The most recent fix, for choosing which job sites to watch.
    var lastFix: LocationFix? { get }
    /// Shows the system prompt once; does nothing after it's been answered.
    func requestPermission()
    /// One fix, or nil if none came within `timeout` or location is off.
    func currentFix(timeout: TimeInterval) async -> LocationFix?
}
