import Foundation

/// What the widget shows at one moment.
struct Face: Equatable, Sendable {
    /// The longest waiting first.
    var asking: [Message] = []
    var number = 0
    /// Stands in for the question for a moment, so a second tap can't land on the next one.
    var told: Waiting.Last?
    var note: String?
    /// Whether there is no connection to speak of: Board hasn't been heard from for so long that the
    /// widget says so, or an answer couldn't go out.
    var isLate = false

    init(_ waiting: Waiting, told: Waiting.Last? = nil, note: String? = nil, isLate: Bool = false) {
        asking = waiting.asking
        number = waiting.number
        self.told = told
        self.note = note
        self.isLate = isLate
    }

    /// The faces from now on, until Board is asked again. `unsent` is what still waits on this phone, and
    /// `reached` whether Board answered just now.
    static func timeline(_ waiting: Waiting, unsent: [String], reached: Bool, now: Date) -> [(at: Date, face: Face)] {
        var start = now
        var faces: [(at: Date, face: Face)] = []
        if let last = waiting.last, last.at <= now, now < last.at + last.outcome.stays {
            faces.append((now, Face(waiting, told: last, isLate: last.outcome == .waits)))
            start = last.at + last.outcome.stays
        }
        let note = { (at: Date) -> String? in
            if let last = waiting.last, case .refused = last.outcome, at < last.at + AnswerQueue.keep {
                return "“\(last.text)” was not sent."
            }
            if let text = unsent.first {
                return unsent.count == 1 ? "“\(text)” is waiting to be sent." : "\(unsent.count) answers are waiting to be sent."
            }
            return age(of: waiting.asked, at: at, reached: reached)
        }
        let isLate = { (at: Date) in
            !reached && !unsent.isEmpty || age(of: waiting.asked, at: at, reached: reached) != nil
        }
        let older = (waiting.asked.map { asked in ages.map { asked + $0 } } ?? []).filter { $0 > start }
        for at in [start] + older {
            let face = Face(waiting, note: note(at), isLate: isLate(at))
            if face != faces.last?.face { faces.append((at, face)) }
        }
        return faces
    }

    // MARK: How old it is

    private static let hour: TimeInterval = 3600
    private static let ages = [hour / 4, hour / 2, hour * 3 / 4] + (1..<24).map { hour * Double($0) } + (1...7).map { hour * 24 * Double($0) }

    /// Nothing while it is new. With Board reached, it is asked again long before this says anything.
    static func age(of asked: Date?, at now: Date, reached: Bool = true) -> String? {
        guard let asked else { return reached ? nil : "Can’t reach Board." }
        let age = now.timeIntervalSince(asked)
        guard let known = ages.last(where: { $0 <= age }), known >= (reached ? hour * 2 : 0) else { return nil }
        let words =
            switch known {
            case ..<hour: "\(Int(known / 60)) minutes"
            case hour: "an hour"
            case ..<(hour * 24): "\(Int(known / hour)) hours"
            case hour * 24: "a day"
            default: "\(Int(known / hour / 24)) days"
            }
        return "Last heard from Board \(words) ago."
    }
}

extension Waiting.Last.Outcome {
    /// How long the widget says only this.
    var stays: TimeInterval {
        switch self {
        case .sending: 15
        case .sent: 4
        case .waits: 6
        case .refused: 10
        }
    }
}

extension Message {
    /// Without the answers that a notification has under it.
    var question: String { body?.components(separatedBy: "\n").first ?? "" }

    /// Opens its card in the app. Its links start with Board's first name, as they did in the first version.
    var link: URL? {
        guard let item else { return nil }
        return URL(string: "bodo://card")?.appending(queryItems: [URLQueryItem(name: "item", value: item)])
    }
}
