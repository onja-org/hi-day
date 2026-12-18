import AppIntents
import Foundation

// The Stop and Start buttons on the Lock Screen, the Dynamic Island and the
// home-screen widget.
//
// Both targets compile these, because a widget can only show a button for
// an intent it knows. As `LiveActivityIntent`s they run in the *app's*
// process, launched in the background if need be, so a tap goes through
// the same write-first queue as one made on the timer screen. The widget
// extension's copy never runs; it compiles without the app's model.

struct StopTimerIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Stop hi day timer"
    static let description: IntentDescription? = IntentDescription("Stops the hi day timer running on this iPhone.")

    init() {}

    func perform() async throws -> some IntentResult {
        #if !WIDGET_EXTENSION
        await TimerIntentHandler.stop()
        #endif
        return .result()
    }
}

struct ResumeTimerIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Start hi day timer"
    static let description: IntentDescription? = IntentDescription("Starts the hi day timer again on the Project this iPhone tracked last.")

    init() {}

    func perform() async throws -> some IntentResult {
        #if !WIDGET_EXTENSION
        await TimerIntentHandler.resume()
        #endif
        return .result()
    }
}
