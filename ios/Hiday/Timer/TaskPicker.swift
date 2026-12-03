import SwiftUI

/// Picks a Task (or none) before starting a Project that has Tasks.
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
                        Label("No task", systemImage: "play.circle")
                    }
                }
                Section("Tasks") {
                    if isLoading {
                        ProgressView()
                    } else if shown.isEmpty {
                        Text(search.isEmpty ? "This project has no open tasks." : "No tasks match.")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(shown) { task in
                        Button {
                            onPick(task)
                        } label: {
                            Text(task.name).foregroundStyle(.primary)
                        }
                    }
                }
            }
            .searchable(text: $search, prompt: "Search tasks")
            .navigationTitle(project.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
            .task {
                tasks = await model.tasks(for: project)
                isLoading = false
            }
        }
        .presentationDetents([.medium, .large])
    }
}
