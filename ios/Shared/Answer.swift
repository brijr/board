import Foundation

/// An answer on its way, from the tap until Bodo has it. The board keeps the same thing, `Outgoing` in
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
    var waiting = true

    /// Its tag, for the number on the icon.
    var tag: String?

    init(text: String, message: Message, to: Target, now: Date = .now) {
        key = Self.newKey(now)
        id = message.item ?? ""
        self.text = text
        about = message.question
        self.to = to
        at = Self.milliseconds(now)
        tag = message.tag
    }
}

typealias AnswerQueue = Outbox<Answer>

extension Kept<[Answer]> {
    static var answers: Self { Kept(file: Store.folder.appending(path: "answers.json"), empty: []) }
}
