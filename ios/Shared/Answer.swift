import Foundation

/// An answer on its way, from the tap until Board has it. The page keeps the same thing, `Outgoing` in
/// src/web/drafts.ts, so it can take over what waits here.
struct Answer: Outgoing, Equatable, Identifiable {
    var key: String
    /// The card it answers.
    var id: String
    var text: String
    /// Which question it is for.
    var about: String
    var to: Target
    var at: Double
    var board: URL?
    var waiting = true

    /// Its tag, for the number on the icon.
    var tag: String?

    init(text: String, message: Message, to: Target, board: URL? = Store.board, now: Date = .now) {
        key = Self.newKey(now)
        id = message.item ?? ""
        self.text = text
        about = message.question
        self.to = to
        at = Self.milliseconds(now)
        self.board = board
        tag = message.tag
    }
}

typealias AnswerQueue = Outbox<Answer>

extension Answer {
    /// Whether it is for the board that the phone is on.
    var isHere: Bool { board == Store.board }
}

extension Kept<[Answer]> {
    static var answers: Self { Kept(file: Store.folder.appending(path: "answers.json"), empty: []) }
}
