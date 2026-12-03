import SwiftUI

struct SignInView: View {
    @Environment(AppModel.self) private var app
    @State private var model = SignInModel()
    @State private var showsServer = false

    var body: some View {
        VStack(spacing: 24) {
            Spacer()

            VStack(spacing: 8) {
                Text("hiday")
                    .font(.system(size: 44, weight: .bold, design: .rounded))
                    .foregroundStyle(Color.accentColor)
                Text("Track your time from your phone.")
                    .font(.body)
                    .foregroundStyle(.secondary)
            }

            if let message = app.signedOutMessage {
                Label(message, systemImage: "info.circle")
                    .font(.callout)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.yellow.opacity(0.15), in: RoundedRectangle(cornerRadius: 12))
            }

            Spacer()

            VStack(spacing: 12) {
                switch model.phase {
                case .waitingForApproval:
                    ProgressView()
                    Text("Approve this phone in the browser window to finish signing in.")
                        .font(.callout)
                        .multilineTextAlignment(.center)
                        .foregroundStyle(.secondary)
                    Button("Cancel", role: .cancel) { model.cancel() }
                default:
                    if case .failed(let message) = model.phase {
                        Text(message)
                            .font(.callout)
                            .foregroundStyle(.red)
                            .multilineTextAlignment(.center)
                    }
                    Button {
                        model.signIn(into: app)
                    } label: {
                        Group {
                            if model.phase == .starting {
                                ProgressView().tint(.white)
                            } else {
                                Text("Log in")
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 24)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .disabled(model.isWorking)

                    Text("You'll log in on the hiday website, then come straight back here.")
                        .font(.footnote)
                        .multilineTextAlignment(.center)
                        .foregroundStyle(.secondary)
                }
            }

            DisclosureGroup("Self-hosted server", isExpanded: $showsServer) {
                TextField("https://api.example.com", text: $model.serverText)
                    .textContentType(.URL)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textFieldStyle(.roundedBorder)
                    .padding(.top, 8)
                    .disabled(model.isWorking)
            }
            .font(.footnote)
            .tint(.secondary)
        }
        .padding(24)
    }
}

#Preview {
    SignInView().environment(AppModel())
}
