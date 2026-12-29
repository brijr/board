import Foundation
import UserNotifications
import WidgetKit

/// What the app and its extensions both read and write.
enum Store {
    /// Named for Board's first name. In another group the app would forget the address and what waits.
    static let group = Bundle.main.object(forInfoDictionaryKey: "BodoGroup") as? String ?? ""
    static var defaults: UserDefaults { UserDefaults(suiteName: group) ?? .standard }
    static var folder: URL {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) ?? .applicationSupportDirectory
    }

    static var board: URL? {
        get { defaults.url(forKey: "board") }
        set {
            if newValue != board {
                // What waits stays with the one it was for
                Kept.answers.belong(to: board)
                Kept.parcels.belong(to: board)
                try? Agent.kept.change { $0 = [] }
            }
            defaults.set(newValue, forKey: "board")
        }
    }

    /// Whether notifications may say what is asked, and the Lock Screen with them.
    static var showsQuestion: Bool {
        get { defaults.object(forKey: "showQuestion") as? Bool ?? true }
        set {
            guard newValue != showsQuestion else { return }
            defaults.set(newValue, forKey: "showQuestion")
            WidgetCenter.shared.reloadAllTimelines()
        }
    }
}

/// What waits, as far as this phone knows: for the number on the icon, and for the widget.
struct Waiting: Codable, Equatable, Sendable {
    var count = 0
    var open: [String]?
    /// Answered on this phone, though Board may not have it yet.
    var answered: Set<String> = []
    /// The questions themselves, in the order they stand there. Board may have more than came here.
    var questions: [Message] = []
    /// When Board last said what waits.
    var asked: Date?
    /// What the widget has to say about an answer.
    var last: Last?

    struct Last: Codable, Equatable, Sendable {
        enum Outcome: Codable, Equatable, Sendable { case sending, sent, waits, refused(String) }
        var text: String
        var outcome: Outcome
        var at = Date.now
    }

    var number: Int { max(0, count - answeredHere) }

    /// What can still be answered, the longest waiting first.
    var asking: [Message] {
        questions.filter { question in
            guard let tag = question.tag else { return false }
            return !answered.contains(tag) && open?.contains(tag) != false
        }
    }

    private var answeredHere: Int {
        guard let open else { return answered.count }
        return answered.intersection(open).count
    }

    /// Takes in what Board says now.
    mutating func heard(count: Int, open: [String]?, questions now: [Message]? = nil, at: Date = .now) {
        self.count = count
        self.open = open
        asked = at
        if let now { questions = now }
        if let open {
            answered.formIntersection(open)
            questions.removeAll { !open.contains($0.tag ?? "") }
        }
    }

    /// Takes in a notification, which brings a question along unless its words are hidden.
    mutating func heard(_ message: Message) {
        guard let count = message.count else { return }
        heard(count: count, open: message.open)
        guard Store.showsQuestion, message.title != nil, let tag = message.tag else { return }
        var question = message
        (question.count, question.open) = (nil, nil)
        if let index = questions.firstIndex(where: { $0.tag == tag }) {
            questions[index] = question
        } else {
            questions.append(question)
        }
    }

    /// Follows the board on the screen, where some may be answered though Board doesn't have it yet.
    /// `items` are the cards that wait there. The board may not know of what is still `onItsWay` from here.
    mutating func shows(_ number: Int, items: [String]?, onItsWay: Set<String>) {
        for question in questions {
            guard let items, let tag = question.tag, let item = question.item, !onItsWay.contains(tag) else { continue }
            if items.contains(item) { answered.remove(tag) } else { answered.insert(tag) }
        }
        count = number + answeredHere
    }
}

// MARK: On this phone

extension Waiting {
    private static let kept = Kept(file: Store.folder.appending(path: "waiting.json"), empty: Waiting())

    static var saved: Waiting {
        get { kept.read() }
        set { change { $0 = newValue } }
    }

    /// Changes it, and has the widget drawn again when that shows there.
    @discardableResult
    static func change(redraw: Bool = true, _ body: (inout Waiting) -> Void) -> Waiting {
        func turn(_ waiting: inout Waiting) -> (Waiting, Waiting) {
            let before = waiting
            body(&waiting)
            return (before, waiting)
        }
        var unkept = saved
        let (before, after) = (try? kept.change { turn(&$0) }) ?? turn(&unkept)
        let shows = { Face($0, note: Face.age(of: $0.asked, at: .now)) }
        if redraw, shows(before) != shows(after) { WidgetCenter.shared.reloadAllTimelines() }
        return after
    }

    /// Asks Board what waits, which may have changed without word of it. False when it can't be reached.
    @discardableResult
    static func refresh(redraw: Bool = true, patience: TimeInterval = 12) async -> Bool {
        let start = Date.now
        guard let board = Store.board, let now = try? await Board(url: board).waiting(patience: patience) else { return false }
        change(redraw: redraw) {
            // A notification that came meanwhile knows more, and so does another board
            guard ($0.asked ?? .distantPast) <= start, Store.board == board else { return }
            $0.heard(count: now.count, open: now.open, questions: now.questions, at: start)
        }
        return true
    }

    /// Takes away the notifications of questions that are closed.
    static func tidy(open: [String]?, keys: PushKeys?) async {
        guard let open else { return }
        let center = UNUserNotificationCenter.current()
        let closed = await center.deliveredNotifications().compactMap { shown -> String? in
            guard let tag = Message(userInfo: shown.request.content.userInfo, keys: keys)?.tag else { return nil }
            return open.contains(tag) ? nil : shown.request.identifier
        }
        if !closed.isEmpty { center.removeDeliveredNotifications(withIdentifiers: closed) }
    }
}
