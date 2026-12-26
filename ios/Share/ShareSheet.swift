import SwiftUI

struct ShareSheet: View {
    @Bindable var draft: Draft
    var cancel: () -> Void
    var send: () -> Void

    var body: some View {
        NavigationStack {
            Group {
                if draft.isSetUp {
                    list
                } else {
                    Words("Open Board to connect it first.")
                }
            }
            .navigationTitle("Send to an agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: cancel) }
                if draft.isSetUp {
                    ToolbarItem(placement: .confirmationAction) { Button("Send", action: send).disabled(!draft.canSend) }
                }
            }
        }
        .tint(.primary)
    }

    private var list: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: 12) {
                    if !draft.shots.isEmpty { Shots(shots: draft.shots) }
                    if let words = draft.words { Text(words).font(.subheadline).foregroundStyle(.secondary).lineLimit(3) }
                    TextField("Add a line", text: $draft.line, axis: .vertical).lineLimit(1...5)
                }
                .padding(.vertical, 4)
            }
            Section("To") {
                if draft.agents.count > 7 {
                    TextField("Search", text: $draft.search).autocorrectionDisabled().submitLabel(.done)
                }
                ForEach(draft.found) { agent in
                    Button { draft.to = agent.id } label: { Row(agent: agent, isPicked: agent.id == draft.to) }
                }
                if let problem = draft.problem {
                    Text(problem).foregroundStyle(.secondary)
                } else if draft.agents.isEmpty {
                    ProgressView().frame(maxWidth: .infinity)
                } else if draft.found.isEmpty {
                    Text("No agent with that name.").foregroundStyle(.secondary)
                }
            }
        }
        .listSectionSpacing(.compact)
        .contentMargins(.top, 8, for: .scrollContent)
        .scrollDismissesKeyboard(.interactively)
    }
}

private struct Words: View {
    var text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).foregroundStyle(.secondary).padding(20).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

private struct Shots: View {
    var shots: [Draft.Shot]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(shots) { shot in
                        Group {
                            if let preview = shot.preview {
                                Image(uiImage: preview).resizable().scaledToFit()
                            } else {
                                Rectangle().fill(.fill.tertiary).frame(width: 64)
                                    .overlay { if shot.isBroken { Image(systemName: "photo.badge.exclamationmark").foregroundStyle(.secondary) } else { ProgressView() } }
                            }
                        }
                        .clipShape(.rect(cornerRadius: 8, style: .continuous))
                        .overlay { RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(.separator, lineWidth: 0.5) }
                    }
                }
            }
            .scrollIndicators(.hidden)
            .frame(height: 128)
            .accessibilityElement()
            .accessibilityLabel(shots.count == 1 ? "1 picture" : "\(shots.count) pictures")
            if shots.contains(where: \.isBroken) {
                Text(shots.count == 1 ? "This picture can’t be opened." : "A picture that can’t be opened stays behind.").font(.footnote).foregroundStyle(.secondary)
            }
        }
    }
}

/// An agent as the board shows it: the project, and what the thread is called.
private struct Row: View {
    var agent: Agent
    var isPicked: Bool
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(agent.project).font(.subheadline.weight(.semibold))
                Text(agent.title).font(.subheadline).foregroundStyle(.secondary).lineLimit(size.isAccessibilitySize ? 4 : 2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "checkmark").fontWeight(.semibold).opacity(isPicked ? 1 : 0).accessibilityHidden(true)
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isPicked ? .isSelected : [])
    }
}
