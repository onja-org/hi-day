import Foundation

/// Holds the one `TimerModel` for the signed-in person.
///
/// The timer screen and the Lock Screen / widget buttons must share it: two
/// models would mean two queues writing the same file, and a tap could be
/// lost between them. A button pressed with the app closed launches it in
/// the background, and the model is made here from the saved session.
@MainActor
final class TimerHub {
    static let shared = TimerHub()

    private(set) var model: TimerModel?
    private let makeModel: @MainActor (StoredSession) -> TimerModel
    private let loadSession: @MainActor () -> StoredSession?

    init(
        makeModel: (@MainActor (StoredSession) -> TimerModel)? = nil,
        loadSession: (@MainActor () -> StoredSession?)? = nil
    ) {
        self.makeModel = makeModel ?? { TimerModel(session: $0) }
        self.loadSession = loadSession ?? { SessionStore.load() }
    }

    /// The model for `session`: the one already open, or a new one for a
    /// different sign-in.
    func model(for session: StoredSession) -> TimerModel {
        if let model, model.session.deviceToken == session.deviceToken {
            return model
        }
        let created = makeModel(session)
        model = created
        return created
    }

    /// The signed-in person's model, or nil when nobody is signed in.
    func signedInModel() -> TimerModel? {
        if let model { return model }
        return loadSession().map(model(for:))
    }

    /// Signed out: the next sign-in starts from a fresh model.
    func forget() {
        model = nil
    }
}

/// What the Lock Screen and widget buttons do (`TimerIntents.swift`).
@MainActor
enum TimerIntentHandler {
    static func stop(hub: TimerHub? = nil) async {
        guard let model = (hub ?? .shared).signedInModel(), let entry = model.running else { return }
        let name = model.project(id: entry.projectId)?.name
        await model.stop(refreshAfter: false)
        if model.running == nil { TimerNotices.post(started: false, projectName: name) }
    }

    static func resume(hub: TimerHub? = nil) async {
        guard let model = (hub ?? .shared).signedInModel(), model.running == nil, model.canResume else { return }
        await model.resume(refreshAfter: false)
        if let entry = model.running {
            TimerNotices.post(started: true, projectName: model.project(id: entry.projectId)?.name)
        }
    }
}
