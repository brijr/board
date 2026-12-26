import Foundation
import Testing
import UserNotifications

private let to = Target(kind: .post, postId: "p1", resolve: true, seen: .init(replies: [], open: true))
private let message = {
    var message = try! JSONDecoder().decode(Message.self, from: Data("{}".utf8))
    message.item = "post:p1"
    message.body = "Ship it?\nYes / No"
    message.tag = "t1"
    return message
}()

/// Stands in for Board, which keeps one answer for each key.
private actor FakeBoard {
    var heard = Heard.sent
    var arrived: [String] = []
    var tries: [String] = []
    /// It gets there, and the word back is lost.
    var losesWord = false

    func set(_ heard: Heard, losesWord: Bool = false) {
        self.heard = heard
        self.losesWord = losesWord
    }
    func take(_ answer: Answer) -> Heard {
        tries.append(answer.key)
        if heard == .sent || losesWord, !arrived.contains(answer.key) { arrived.append(answer.key) }
        return losesWord ? .unreachable : heard
    }
    func has(_ key: String) -> Bool? { heard == .unreachable ? nil : arrived.contains(key) }
}

struct QueueTests {
    private let board = FakeBoard()
    private let file = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString)/waiting.json")

    private func queue(now: Date = .now) -> AnswerQueue {
        AnswerQueue(
            file: file, send: { [board] in await board.take($0) }, wasSent: { [board] in await board.has($0.key) }, now: { now })
    }
    private func answer(_ text: String = "Yes", at: Date = .now) -> Answer { Answer(text: text, message: message, to: to, now: at) }

    @Test func `each tap has a key of its own that Board accepts`() throws {
        let (a, b) = (answer(), answer())
        #expect(a.key != b.key)
        #expect(a.key.wholeMatch(of: /[a-z0-9]{25}/) != nil)
        // Board and the page read the time of the tap from it
        let at = try #require(Int(a.key.prefix(9), radix: 36))
        #expect(abs(Double(at) - a.at) <= 1)
        #expect(a.about == "Ship it?")
        #expect(a.id == "post:p1")
    }

    @Test func `it is on the phone before it goes out, and until Board has it`() async throws {
        let answer = answer()
        await board.set(.unreachable)
        let first = queue()
        await first.add(answer)
        #expect(await queue().waiting == [answer])
        #expect(await first.deliver(answer.key) == .unreachable)

        // The app was stopped and started
        let second = queue()
        await board.set(.sent)
        let done = await second.flush()
        #expect(done.map(\.0) == [answer])
        #expect(done.map(\.1) == [.sent])
        #expect(await queue().waiting.isEmpty)
    }

    @Test func `trying again uses the same key, so it counts once`() async {
        let answer = answer()
        let queue = queue()
        await queue.add(answer)
        await board.set(.sent, losesWord: true)
        #expect(await queue.deliver(answer.key) == .unreachable)
        await board.set(.sent)
        #expect(await queue.deliver(answer.key) == .sent)
        #expect(await board.tries == [answer.key, answer.key])
        #expect(await board.arrived == [answer.key])
    }

    @Test func `one that is turned down is not tried again`() async {
        let answer = answer()
        let queue = queue()
        await queue.add(answer)
        await board.set(.refused("It was closed."))
        #expect(await queue.deliver(answer.key) == .refused("It was closed."))
        #expect(await queue.flush().isEmpty)
        #expect(await board.tries.count == 1)
    }

    @Test func `after 12 hours it only asks whether it had arrived`() async {
        let old = Date.now.addingTimeInterval(-12.5 * 3600)
        let (lost, arrived) = (answer("Yes", at: old), answer("No", at: old))
        let queue = queue()
        await queue.add(lost)
        await queue.add(arrived)
        _ = await board.take(arrived)
        await board.set(.unreachable)
        #expect(await queue.flush().isEmpty)
        await board.set(.sent)
        let done = await queue.flush()
        #expect(done.count == 2)
        #expect(done.first { $0.0.key == arrived.key }?.1 == .sent)
        guard case .refused(let why) = done.first(where: { $0.0.key == lost.key })?.1 else { return #expect(Bool(false)) }
        #expect(why.contains("12 hours"))
        #expect(await board.tries == [arrived.key])
    }

    @Test func `oldest first, and it stops at the first that can't be sent`() async {
        let (late, early) = (answer("B"), answer("A", at: .now.addingTimeInterval(-60)))
        let queue = queue()
        await queue.add(late)
        await queue.add(early)
        await board.set(.unreachable)
        #expect(await queue.flush().isEmpty)
        #expect(await board.tries == [early.key])
        await board.set(.sent)
        #expect(await queue.flush().map(\.0.text) == ["A", "B"])
    }

    /// As the app and its widget would, each with a queue of its own on the same file.
    @Test func `two at once lose nothing and send nothing twice`() async {
        let queues = [queue(), queue()]
        let answers = (0..<60).map { answer("\($0)") }
        await withTaskGroup { group in
            for (n, answer) in answers.enumerated() {
                group.addTask { await queues[n % 2].add(answer) }
                if n % 5 == 0 { group.addTask { _ = await queues[(n + 1) % 2].flush() } }
            }
        }
        await withTaskGroup { group in
            for queue in queues { group.addTask { _ = await queue.flush() } }
        }
        #expect(await board.arrived.sorted() == answers.map(\.key).sorted())
        #expect(await queues[0].waiting.isEmpty)
        #expect(await queues[1].waiting.isEmpty)
    }

    @Test func `one sees what the other added, and what it got rid of`() async {
        let (app, widget) = (queue(), queue())
        let answer = answer()
        await widget.add(answer)
        #expect(await app.waiting == [answer])
        #expect(await app.deliver(answer.key) == .sent)
        #expect(await widget.waiting.isEmpty)
        #expect(await widget.flush().isEmpty)
        #expect(await board.tries == [answer.key])
    }
}

struct SendingTests {
    private func body(_ to: Target) throws -> (String, NSDictionary) {
        let (path, body) = Board.sending(Answer(text: "Yes", message: message, to: to))
        var json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any])
        #expect(json.removeValue(forKey: "key") != nil)
        return (path, json as NSDictionary)
    }

    @Test func `goes where the page would send it`() throws {
        let (path, reply) = try body(to)
        #expect(path == "api/posts/p1/replies")
        #expect(reply == ["message": "Yes", "author": "you", "source": "human", "resolve": true, "seen": ["replies": [], "open": true]])

        let seen = Target.Seen(card: "c", replies: [])
        let (action, signal) = try body(Target(kind: .question, host: "mbp", runId: "r", waitName: "w", seen: seen))
        #expect(action == "api/t3/action")
        #expect(signal == ["action": "signal", "host": "mbp", "runId": "r", "waitName": "w", "value": ["choice": "Yes"], "seen": ["card": "c", "replies": []]])
        let (_, send) = try body(Target(kind: .request, host: "mbp", threadId: "t"))
        #expect(send == ["action": "send", "host": "mbp", "threadId": "t", "message": "Yes"])
    }

    @Test func `tells being turned down from not getting there`() throws {
        let url = try #require(URL(string: "https://board.test/"))
        let heard = { (status: Int, body: String) in
            Board.heard(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
        #expect(heard(201, "{}") == .sent)
        #expect(heard(409, #"{"error":"It was closed."}"#) == .refused("It was closed."))
        // T3 on another machine said no, which Board passes on
        #expect(heard(502, #"{"ok":false,"error":"That thread is gone."}"#) == .refused("That thread is gone."))
        // Tailscale speaking for a Board that isn't there
        #expect(heard(502, "Bad gateway") == .unreachable)
        #expect(heard(503, "") == .unreachable)
    }

    @Test(arguments: [
        ("board.example.ts.net", ["https://board.example.ts.net/", "http://board.example.ts.net/"]),
        (" HTTPS://Board.example.ts.net/?item=1 ", ["https://board.example.ts.net/"]),
        ("http://studio:3333", ["http://studio:3333/"]),
        ("studio:3333", ["https://studio:3333/", "http://studio:3333/"]),
        ("ftp://studio", []),
        ("javascript:alert(1)", []),
        ("", []),
    ])
    func `an address as people type it`(typed: String, meant: [String]) {
        #expect(Board.addresses(from: typed).map(\.absoluteString) == meant)
    }
}

struct ButtonTests {
    private func answers(_ choices: [String], unlock: Bool = false) -> Message.Answers { .init(to: to, choices: choices, unlock: unlock) }

    @Test func `a button for each choice, and one to write something`() {
        let answers = answers(["Ship it", "Hold"])
        #expect(answers.actions.map(\.title) == ["Ship it", "Hold", "Reply…"])
        #expect(answers.actions.last is UNTextInputNotificationAction)
        #expect(answers.actions.allSatisfy { !$0.options.contains(.authenticationRequired) && !$0.options.contains(.foreground) })
        #expect(answers.text(action: "choice:1") == "Hold")
        #expect(answers.text(action: "choice:2") == nil)
        #expect(answers.text(action: "reply", typed: " Tomorrow \n") == "Tomorrow")
        #expect(answers.text(action: "reply", typed: " ") == nil)
        #expect(answers.text(action: UNNotificationDefaultActionIdentifier) == nil)
    }

    @Test func `the plain notification gets its own words, number and buttons`() {
        let plain = UNMutableNotificationContent()
        plain.title = "Board"
        plain.body = "Has a question for you."
        var asked = message
        asked.title = "shop: claude"
        asked.count = 3
        asked.answers = answers(["Yes", "No"])
        let content = asked.content(from: plain, number: 2)
        #expect([content.title, content.body] == ["shop: claude", "Ship it?\nYes / No"])
        #expect(content.badge == 2)
        #expect(content.categoryIdentifier == asked.answers?.category.identifier)

        // One without a question changes no number, and has no buttons
        var test = message
        test.body = nil
        let kept = test.content(from: plain, number: 2)
        #expect([kept.title, kept.body, kept.categoryIdentifier] == ["Board", "Has a question for you.", ""])
        #expect(kept.badge == nil)
    }

    @Test func `what goes into T3 needs you`() {
        let actions = answers([], unlock: true).actions
        #expect(actions.map(\.title) == ["Reply…"])
        #expect(actions.allSatisfy { $0.options.contains(.authenticationRequired) })
    }

    @Test func `the same buttons are one kind of notification`() {
        #expect(answers(["Yes", "No"]).category.identifier == answers(["Yes", "No"]).category.identifier)
        #expect(answers(["Yes", "No"]).category.identifier != answers(["No", "Yes"]).category.identifier)
        #expect(answers(["Yes"]).category.identifier != answers(["Yes"], unlock: true).category.identifier)
    }
}
