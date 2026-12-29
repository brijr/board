import AppIntents

/// A tap on an answer on the widget. iOS runs it in the app, without opening it, because that is where
/// answers are kept and sent from.
struct AnswerIntent: AppIntent {
    static let title: LocalizedStringResource = "Answer a question"
    static let isDiscoverable = false
    static let authenticationPolicy = IntentAuthenticationPolicy.requiresAuthentication
    static let allowedExecutionTargets: IntentExecutionTargets = .main

    /// The question as it was on the widget, so Board can tell when the answer is late.
    @Parameter(title: "Question") var question: String
    @Parameter(title: "Answer") var choice: String
    /// Whose question it was, which may still be on the widget when the phone has moved on.
    @Parameter(title: "Board") var board: URL?

    /// Set by the app.
    @MainActor static var give: (@MainActor (Answer) async -> Void)?

    /// Does nothing.
    init() {
        question = ""
        choice = ""
    }

    init(_ choice: String, to message: Message) {
        question = (try? JSONEncoder().encode(message)).map { String(decoding: $0, as: UTF8.self) } ?? ""
        self.choice = choice
        board = Store.board
    }

    func perform() async throws -> some IntentResult {
        if let message = try? JSONDecoder().decode(Message.self, from: Data(question.utf8)), let to = message.answers?.to {
            await Self.give?(Answer(text: choice, message: message, to: to, board: board ?? Store.board))
        }
        return .result()
    }
}
