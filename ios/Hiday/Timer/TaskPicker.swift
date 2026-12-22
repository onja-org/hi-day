import SwiftUI

/// Picks a Task (or none) before starting a Project that has Tasks.
@MainActor
struct TaskPicker: View {
    let project: Project
    let model: TimerModel
    let onPick: (ProjectTask?) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var tasks: [ProjectTask] = []
    @State private var isLoading = true
    @State private var search = ""

    private var shown: [ProjectTask] {
        let query = search.trimmingCharacters(in: .whitespaces)
        guard !query.isEmpty else { return tasks }
        return tasks.filter { $0.name.localizedCaseInsensitiveContains(query) }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button {
                        onPick(nil)
                    } label: {
                        HStack(spacing: 12) {
                            playSquare
                            Text("No task")
                                .font(.brand(16, .semibold))
                                .foregroundStyle(Brand.ink)
                        }
                    }
                }
                .listRowBackground(Brand.sunTint)

                Section {
                    if isLoading {
                        ProgressView().tint(Brand.ink)
                    } else if shown.isEmpty {
                        Text(search.isEmpty ? "This project has no open tasks." : "No tasks match.")
                            .font(.brand(15, relativeTo: .callout))
                            .foregroundStyle(Brand.inkMuted)
                    }
                    ForEach(shown) { task in
                        Button {
                            onPick(task)
                        } label: {
                            Text(task.name)
                                .font(.brand(16, .medium))
                                .foregroundStyle(Brand.ink)
                        }
                    }
                } header: {
                    Text("Tasks")
                        .font(.brand(13, .bold, relativeTo: .footnote))
                        .tracking(1.2)
                        .foregroundStyle(Brand.inkMuted)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Brand.chalk)
            .tint(Brand.volt)
            .searchable(text: $search, prompt: "Search tasks")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Brand.sun, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text(project.name)
                        .font(.brandDisplay(18, relativeTo: .headline))
                        .foregroundStyle(Brand.ink)
                        .lineLimit(1)
                }
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .font(.brand(16, .bold))
                        .foregroundStyle(Brand.ink)
                }
            }
            .task {
                tasks = await model.tasks(for: project)
                isLoading = false
            }
        }
        .presentationDetents([.medium, .large])
    }

    private var playSquare: some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        return Image(systemName: "play.fill")
            .font(.system(size: 13, weight: .black))
            .foregroundStyle(Brand.ink)
            .frame(width: 36, height: 36)
            .background(Brand.sun, in: shape)
            .overlay(shape.strokeBorder(Brand.ink, lineWidth: 2))
    }
}
