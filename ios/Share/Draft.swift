import SwiftUI
import UniformTypeIdentifiers

/// What the sheet shows, until it is sent.
@MainActor @Observable
final class Draft {
    struct Shot: Identifiable {
        let id = UUID()
        var picture: Parcel.Picture?
        var preview: UIImage?
        var isBroken = false
    }

    /// What Board takes with one message.
    private static let most = 8

    private(set) var shots: [Shot] = []
    /// The link or the text that was shared.
    private(set) var words: String?
    private(set) var isLoading = true
    var line = ""

    private(set) var agents: [Agent] = []
    var to: Agent.ID?
    var search = "" { didSet { pick() } }
    /// Why there is nobody to send to.
    private(set) var problem: String?

    @ObservationIgnored private let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)

    /// The agents are there, also when the phone moves on meanwhile.
    private let board = Store.board
    var isSetUp: Bool { board != nil }

    init() { show(Agent.kept.read()) }

    // MARK: Who

    var found: [Agent] { search.isEmpty ? agents : agents.filter { $0.matches(search) } }

    /// Those that the phone knew of show meanwhile.
    func findAgents() async {
        guard isSetUp else { return }
        do {
            show(try await Agent.refresh(on: board))
            problem = agents.isEmpty ? "No agents are running in T3 right now." : nil
        } catch {
            if agents.isEmpty { problem = (error as? Board.Failure)?.errorDescription ?? "Can’t reach Board, and this phone doesn’t know your agents yet." }
        }
    }

    private func show(_ now: [Agent]) {
        agents = Agent.ordered(now, last: Agent.last)
        pick()
    }

    /// Stays with the one that was picked, as long as it can be seen.
    private func pick() {
        if !found.contains(where: { $0.id == to }) { to = found.first?.id }
    }

    // MARK: What

    func load(_ items: [NSExtensionItem]) async {
        defer { isLoading = false }
        let all = items.flatMap { $0.attachments ?? [] }
        let pictures = all.filter { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }.prefix(Self.most)
        shots = pictures.map { _ in Shot() }
        // One at a time, for the little memory there is
        for (n, provider) in pictures.enumerated() {
            do {
                let ready = try await Self.ready(Self.file(provider, in: folder), in: folder)
                shots[n].picture = ready.picture
                shots[n].preview = ready.preview.map { UIImage(cgImage: $0) }
            } catch {
                shots[n].isBroken = true
            }
        }
        var parts: [String] = []
        for provider in all where !provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            if let text = await Self.words(provider), !parts.contains(text) { parts.append(text) }
        }
        // A page brings its title along
        if pictures.isEmpty, let title = items.first?.attributedContentText?.string, !title.isEmpty, !parts.contains(where: { $0.contains(title) }) {
            parts.insert(title, at: 0)
        }
        words = parts.isEmpty ? nil : parts.joined(separator: "\n")
    }

    var canSend: Bool {
        !isLoading && to != nil
            && (shots.contains { $0.picture != nil } || words != nil || !line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }

    /// Everything in its place to be sent.
    func packed() -> Parcel? {
        guard canSend, let agent = agents.first(where: { $0.id == to }) else { return nil }
        let text = [line.trimmingCharacters(in: .whitespacesAndNewlines), words ?? ""].filter { !$0.isEmpty }.joined(separator: "\n\n")
        var parcel = Parcel(text, to: agent, on: board)
        try? FileManager.default.createDirectory(at: Parcel.folder, withIntermediateDirectories: true)
        for n in shots.indices {
            guard var picture = shots[n].picture else { continue }
            let from = folder.appending(path: picture.file)
            picture.file = "\(parcel.key)-\(n).\(from.pathExtension)"
            // Shows which one it was, rather than leave it out in silence
            guard (try? FileManager.default.copyItem(at: from, to: Parcel.folder.appending(path: picture.file))) != nil else {
                shots[n].picture = nil
                shots[n].isBroken = true
                return nil
            }
            parcel.pictures.append(picture)
        }
        Agent.last = agent.id
        throwAway()
        return parcel
    }

    func throwAway() { try? FileManager.default.removeItem(at: folder) }

    // MARK: From the app that shares

    @concurrent
    private nonisolated static func ready(_ file: URL, in folder: URL) async throws -> (picture: Parcel.Picture, preview: CGImage?) {
        defer { try? FileManager.default.removeItem(at: file) }
        let shrink = try Shrink(file)
        return (try shrink.write(to: folder), shrink.preview())
    }

    private nonisolated static func file(_ provider: NSItemProvider, in folder: URL) async throws -> URL {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let mine = folder.appending(path: "shared-\(UUID().uuidString)")
        let isFile = await withCheckedContinuation { done in
            _ = provider.loadFileRepresentation(for: .image) { file, _, _ in
                // It is gone after this
                done.resume(returning: file.map { (try? FileManager.default.moveItem(at: $0, to: mine)) != nil } ?? false)
            }
        }
        if isFile, (try? Shrink(mine)) != nil { return mine }
        try? FileManager.default.removeItem(at: mine)
        // Some apps have no file, only the picture they show
        let shown = await withCheckedContinuation { done in
            _ = provider.loadObject(ofClass: UIImage.self) { image, _ in done.resume(returning: (image as? UIImage)?.pngData()) }
        }
        guard let shown else { throw Shrink.Failure() }
        try shown.write(to: mine)
        return mine
    }

    private nonisolated static func words(_ provider: NSItemProvider) async -> String? {
        if provider.canLoadObject(ofClass: URL.self) {
            let link = await withCheckedContinuation { done in
                _ = provider.loadObject(ofClass: URL.self) { link, _ in done.resume(returning: link) }
            }
            if let link { return link.isFileURL ? nil : link.absoluteString }
        }
        guard provider.canLoadObject(ofClass: String.self) else { return nil }
        let text = await withCheckedContinuation { done in
            _ = provider.loadObject(ofClass: String.self) { text, _ in done.resume(returning: text) }
        }
        return text?.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
