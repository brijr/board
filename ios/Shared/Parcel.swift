import Foundation

/// What goes to an agent from the Share menu, from the tap on Send until Board has it.
struct Parcel: Outgoing, Equatable {
    struct Picture: Codable, Equatable, Sendable {
        /// Its name in `Parcel.folder`.
        var file: String
        /// What Board will call it, which comes from what is in it.
        var id: String
        /// Board has it.
        var isUp = false
    }

    var key: String
    var at: Double
    var board: URL?
    var to: Agent
    var text: String
    var pictures: [Picture]

    init(_ text: String, pictures: [Picture] = [], to: Agent, on board: URL? = Store.board, now: Date = .now) {
        key = Self.newKey(now)
        at = Self.milliseconds(now)
        self.board = board
        self.to = to
        self.text = text
        self.pictures = pictures
    }

    /// Pictures stay here until Board has them.
    static var folder: URL { Store.folder.appending(path: "parcels", directoryHint: .isDirectory) }
}

extension Kept<[Parcel]> {
    static var parcels: Self { Kept(file: Store.folder.appending(path: "parcels.json"), empty: []) }

    /// Notes that Board has a picture, so it doesn't go up again.
    fileprivate func isUp(_ picture: String, of key: String) {
        _ = try? change { parcels in
            for i in parcels.indices where parcels[i].key == key {
                for j in parcels[i].pictures.indices where parcels[i].pictures[j].id == picture { parcels[i].pictures[j].isUp = true }
            }
        }
    }
}

/// Sends what was shared: right after the tap from the Share menu, and what had to wait from the app.
@MainActor
final class Parcels {
    let queue: Outbox<Parcel>
    private let kept: Kept<[Parcel]>
    private let folder: URL
    private let server: @Sendable (URL) -> Board
    private let say: Say
    private var laters: [(id: String, later: Later)] = []

    init(
        kept: Kept<[Parcel]> = .parcels, folder: URL = Parcel.folder,
        server: @escaping @Sendable (URL) -> Board = { Board(url: $0) },
        on board: @escaping @Sendable () -> URL? = { Store.board },
        say: Say = Say()
    ) {
        self.kept = kept
        self.folder = folder
        self.server = server
        self.say = say
        queue = Outbox(
            file: kept.file,
            send: { parcel in
                guard let board = parcel.board else { return .unreachable }
                return await server(board).send(parcel, from: folder) { kept.isUp($0, of: parcel.key) }
            },
            wasSent: { parcel in
                guard let board = parcel.board else { return nil }
                return await server(board).wasSent(parcel.key)
            },
            board: board
        )
    }

    /// Sends one that was just tapped.
    func send(_ parcel: Parcel) async {
        // Carries on when iOS stops this in the middle
        await sendLater(parcel, after: 60)
        let notice = Task {
            try await Task.sleep(for: .seconds(8))
            guard await waits(parcel.key) else { return }
            await say.this("Not sent yet", "\(parcel.what) will be sent once Board can be reached. \(parcel.isMany ? "They’re" : "It’s") for “\(parcel.to.title)”.", parcel.key, false)
        }
        for pause in [0, 1, 2, 4] {
            try? await Task.sleep(for: .seconds(pause))
            guard await waits(parcel.key) else { return notice.cancel() }
            if await finish(parcel, await queue.deliver(parcel.key)) { return notice.cancel() }
        }
        _ = await notice.result
    }

    /// Tries all that wait.
    func flush() async {
        for (parcel, heard) in await queue.flush() { await finish(parcel, heard) }
        for parcel in await queue.waiting { await sendLater(parcel, after: Later.pause(parcel.age)) }
        tidy()
    }

    private func waits(_ key: String) async -> Bool { await queue.waiting.contains { $0.key == key } }

    // MARK: What became of it

    /// Whether it is over, one way or the other.
    @discardableResult
    private func finish(_ parcel: Parcel, _ heard: Heard) async -> Bool {
        guard heard != .unreachable else { return false }
        say.takeBack(parcel.key)
        for (_, later) in laters { await later.cancel(parcel.key) }
        for file in parcel.pictures.map(\.file) + [body(parcel.key).lastPathComponent] {
            try? FileManager.default.removeItem(at: folder.appending(path: file))
        }
        if case .refused(let why) = heard {
            await say.this("Not sent", "\(why) \(parcel.what) \(parcel.isMany ? "were" : "was") for “\(parcel.to.title)”.", parcel.key, true)
        }
        return true
    }

    /// Takes away what a sheet left behind that was stopped before it could keep its parcel.
    private func tidy() {
        let keys = kept.read().map(\.key)
        let old = Date.now.addingTimeInterval(-3600)
        for file in (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.creationDateKey])) ?? [] {
            guard !keys.contains(where: file.lastPathComponent.hasPrefix),
                let made = try? file.resourceValues(forKeys: [.creationDateKey]).creationDate, made < old
            else { continue }
            try? FileManager.default.removeItem(at: file)
        }
    }

    // MARK: Without this running

    /// iOS lets only one process at a time use a session, so each has one of its own. The app is woken for
    /// those of the Share menu, and takes them over.
    func use(session id: String, whenDelivered done: (() -> Void)? = nil) {
        if let mine = laters.first(where: { $0.id == id }) {
            mine.later.whenDelivered = done
            return
        }
        let later = Later(id: id, group: Store.group) { [weak self] name, heard in
            let names = name.split(separator: " ").map(String.init)
            guard let self, let key = names.first, await waits(key) else { return }
            if heard == .sent, names.count > 1 { kept.isUp(names[1], of: key) }
            // What is left goes the usual way, and so does one that was turned down
            await flush()
        }
        later.whenDelivered = done
        laters.append((id, later))
    }

    private func body(_ key: String) -> URL { folder.appending(path: "\(key).json") }

    /// Has iOS send the first part that Board doesn't have.
    private func sendLater(_ parcel: Parcel, after wait: TimeInterval) async {
        guard let later = laters.first?.later, let server = parcel.board.map(server) else { return }
        let picture = parcel.pictures.first { !$0.isUp }
        let name = [parcel.key, picture?.id].compactMap(\.self).joined(separator: " ")
        await later.cancel(parcel.key, except: name)
        if let picture {
            await later.send(server.uploading(), file: folder.appending(path: picture.file), key: name, after: wait)
        } else if let request = try? server.posting(parcel) {
            let file = body(parcel.key)
            do {
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                try request.httpBody?.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            } catch { return }
            await later.send(request, file: file, key: name, after: wait)
        }
    }
}

extension Parcel {
    fileprivate var isMany: Bool { pictures.count > 1 }

    /// What it was, for a notification. A long title comes last there, so that nothing else is cut off.
    fileprivate var what: String {
        switch pictures.count {
        case 0: "Your message"
        case 1: "Your picture"
        default: "Your \(pictures.count) pictures"
        }
    }
}
