import SwiftUI

/// The desktop app's sign-in screen: the mark, "Hi there.", a sun Log in
/// button, and the self-hosted server tucked away underneath.
@MainActor
struct SignInView: View {
    @Environment(AppModel.self) private var app
    @State private var model = SignInModel()
    @State private var showsServer = false

    var body: some View {
        VStack(spacing: 0) {
            BrandTitleBar { EmptyView() }

            ScrollView {
                VStack(spacing: 16) {
                    BrandMark(size: 64)
                        .overlay(
                            RoundedRectangle(cornerRadius: 64 * 28 / 120, style: .continuous)
                                .strokeBorder(Brand.ink, lineWidth: 3))

                    VStack(spacing: 8) {
                        Text("Hi there.")
                            .font(.brandDisplay(30, relativeTo: .largeTitle))
                            .tracking(-0.9)
                            .foregroundStyle(Brand.ink)
                        Text(statusText)
                            .font(.brand(16, relativeTo: .callout))
                            .foregroundStyle(Brand.inkMuted)
                            .multilineTextAlignment(.center)
                    }

                    if let message = app.signedOutMessage {
                        BrandNotice(text: message, systemImage: "info.circle")
                    }

                    if case .failed(let message) = model.phase {
                        BrandNotice(text: message, systemImage: "exclamationmark.triangle", tone: .warning)
                    }

                    actions
                        .padding(.top, 4)

                    serverPicker
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 32)
                .frame(maxWidth: 440)
                .frame(maxWidth: .infinity)
                .containerRelativeFrame(.vertical, alignment: .center) { length, _ in length }
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .background(Brand.chalk.ignoresSafeArea())
    }

    private var statusText: String {
        model.phase == .waitingForApproval
            ? "Approve this phone in the browser window to finish signing in."
            : "Sign in from your browser to link this phone."
    }

    @ViewBuilder
    private var actions: some View {
        if model.phase == .waitingForApproval {
            VStack(spacing: 12) {
                ProgressView().tint(Brand.ink)
                Button("Cancel") { model.cancel() }
                    .buttonStyle(.brandSecondary)
            }
        } else {
            Button {
                model.signIn(into: app)
            } label: {
                if model.phase == .starting {
                    ProgressView().tint(Brand.ink)
                } else {
                    Text("Log in")
                }
            }
            .buttonStyle(.brandSun)
            .disabled(model.isWorking)
        }
    }

    private var serverPicker: some View {
        VStack(spacing: 10) {
            Button {
                withAnimation(.easeOut(duration: 0.2)) { showsServer.toggle() }
            } label: {
                HStack(spacing: 4) {
                    Text("Self-hosted? Change server")
                    Image(systemName: "chevron.down")
                        .font(.system(size: 11, weight: .bold))
                        .rotationEffect(.degrees(showsServer ? 180 : 0))
                }
                .font(.brand(14, .bold, relativeTo: .footnote))
                .foregroundStyle(Brand.inkMuted)
                .frame(minHeight: 44)
            }
            .buttonStyle(.plain)

            if showsServer {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Only if your company runs its own hi day. Otherwise leave this alone and just log in.")
                        .font(.brand(13, relativeTo: .footnote))
                        .foregroundStyle(Brand.inkMuted)
                    TextField("https://api.example.com", text: $model.serverText)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .foregroundStyle(Brand.ink)
                        .brandField()
                        .disabled(model.isWorking)
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
    }
}

#Preview {
    SignInView().environment(AppModel())
}
