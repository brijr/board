import SwiftUI

/// Asks where Board is.
struct SetupView: View {
    let app: AppModel
    /// The one to change, if there is one already.
    var current: URL?

    @State private var address = ""
    @State private var problem: String?
    @State private var checking = false
    @State private var tryingDemo = false
    @FocusState private var typing: Bool
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text(current == nil ? "Board" : "Change address").font(.largeTitle.bold())
                    Text("Type the address where you open Board in a browser.")
                        .foregroundStyle(.secondary)
                        .padding(.top, 6)
                    TextField("Address", text: $address, prompt: Text(verbatim: "board.example.ts.net"))
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .focused($typing)
                        .onSubmit(connect)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 50)
                        .background(.fill.tertiary, in: .rect(cornerRadius: 12))
                        .padding(.top, 24)
                    if let problem {
                        Text(problem).font(.callout).foregroundStyle(.red).padding(.top, 10)
                    }
                    Button(action: connect) {
                        // Keeps its size while it looks
                        Text("Connect").opacity(checking ? 0 : 1)
                            .overlay { if checking { ProgressView() } }
                            .frame(maxWidth: .infinity, minHeight: 34)
                    }
                    .buttonStyle(.borderedProminent)
                    .buttonBorderShape(.roundedRectangle(radius: 12))
                    .foregroundStyle(Color(.background))
                    .controlSize(.regular)
                    .padding(.top, 16)
                    more
                }
                .frame(maxWidth: 480, alignment: .leading)
                .padding(.horizontal, 20)
                .padding(.top, current == nil ? 48 : 8)
            }
            .scrollBounceBehavior(.basedOnSize)
            // The board's own, which comes next
            .background(current == nil ? Color(.background) : .clear)
            .toolbar {
                if current != nil {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                }
            }
        }
        .onAppear {
            address = app.offered ?? (inDemo ? nil : current?.absoluteString) ?? ""
            // Not on the first screen, where the keyboard would cover what Board is and the demo
            typing = current != nil && address.isEmpty
        }
        .onChange(of: app.offered) { _, offered in address = offered ?? address }
        .onChange(of: address) { problem = nil }
        .onDisappear { app.offered = nil }
    }

    private var inDemo: Bool { Demo.isDemo(current) }

    /// For somebody without a board yet, and for everybody what becomes of what they send.
    @ViewBuilder private var more: some View {
        if current == nil {
            Button(action: tryDemo) {
                Text("Try the demo").opacity(tryingDemo ? 0 : 1)
                    .overlay { if tryingDemo { ProgressView() } }
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.borderless)
            .padding(.top, 4)
        }
        VStack(spacing: 0) {
            if current == nil || inDemo {
                Text("Board runs on your computer, and your AI agents ask you things there. Get it free at [board.systems](https://board.systems).")
                    .multilineTextAlignment(.center)
            }
            Link(destination: URL(string: "https://board.systems/privacy")!) {
                Text("Privacy").frame(minHeight: 44).padding(.horizontal, 12).contentShape(.rect)
            }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity)
        .padding(.top, current == nil ? 8 : 20)
    }

    private func tryDemo() {
        guard !checking, !tryingDemo else { return }
        tryingDemo = true
        problem = nil
        Task {
            defer { tryingDemo = false }
            let demo = Demo.address()
            let answer = await Board(url: demo).check()
            if answer == .board { return app.connect(to: demo) }
            problem = answer == .demoIsFull
                ? answer.problem : "The demo doesn’t answer. Check that this iPhone is online, or try again in a minute."
        }
    }

    private func connect() {
        guard !checking, !tryingDemo else { return }
        guard !address.trimmingCharacters(in: .whitespaces).isEmpty else { return typing = true }
        checking = true
        problem = nil
        Task {
            defer { checking = false }
            var answers: [Board.Check] = []
            for board in Board.addresses(from: address) {
                let answer = await Board(url: board).check()
                if answer == .board { return app.connect(to: board) }
                answers.append(answer)
            }
            problem = Board.Check.best(of: answers).problem
        }
    }
}
