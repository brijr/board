import Foundation

/// A thread that a message can go to: `SendTo` in src/shared/types.ts.
struct Agent: Codable, Equatable, Identifiable, Sendable {
    var host: String
    var id: String
    var project: String
    var title: String
    /// Which agent runs it.
    var agent: String
    var updatedAt: String

    /// The one that got something last comes first, and the others as Board gave them: the last active first.
    static func ordered(_ agents: [Agent], last: String?) -> [Agent] {
        agents.filter { $0.id == last } + agents.filter { $0.id != last }
    }

    /// Whether every word is somewhere in its names.
    func matches(_ search: String) -> Bool {
        let names = [project, title, agent, host].joined(separator: " ")
        return search.split(separator: " ").allSatisfy { names.localizedStandardContains($0) }
    }
}

extension Agent {
    /// Those that this phone knows of, so the Share menu has them at once.
    static let kept = Kept<[Agent]>(file: Store.folder.appending(path: "agents.json"), empty: [])

    /// The one that got something last from this phone.
    static var last: String? {
        get { Store.defaults.string(forKey: "lastAgent") }
        set { Store.defaults.set(newValue, forKey: "lastAgent") }
    }

    /// Asks Board who there is now.
    @discardableResult
    static func refresh(on board: URL? = Store.board) async throws -> [Agent] {
        guard let board else { return [] }
        let now = try await Board(url: board).agents()
        if Store.board == board { try? kept.change { $0 = now } }
        return now
    }
}
