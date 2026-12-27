import Foundation
import Testing

private func question(_ tag: String, _ body: String? = nil) -> Message {
    var message = Message(tag: tag, title: "shop: claude", body: body ?? "Question \(tag)?\nYes / No")
    message.item = "post:\(tag)"
    message.answers = .init(to: Target(kind: .post, postId: tag, resolve: true, seen: .init(replies: [], open: true)), choices: ["Yes", "No"], unlock: false)
    return message
}

private func waiting(_ tags: String..., asked: Date = .now) -> Waiting {
    var waiting = Waiting()
    waiting.heard(count: tags.count, open: tags, questions: tags.map { question($0) }, at: asked)
    return waiting
}

extension Waiting {
    fileprivate var tags: [String] { asking.compactMap(\.tag) }
}

struct WaitingTests {
    @Test func `an answer brings up the next question, and the number goes down`() {
        var waiting = waiting("a", "b", "c")
        waiting.answered.insert("a")
        #expect(waiting.tags == ["b", "c"])
        #expect(waiting.number == 2)
        // Board was asked before the answer got there
        waiting.heard(count: 3, open: ["a", "b", "c"], questions: ["a", "b", "c"].map { question($0) })
        #expect(waiting.tags == ["b", "c"])
        // Turned down, while it still waits
        waiting.answered.remove("a")
        #expect(waiting.tags == ["a", "b", "c"])
    }

    @Test func `one that closed elsewhere is gone, also when only its name came`() {
        var waiting = waiting("a", "b")
        waiting.heard(count: 1, open: ["b"])
        #expect(waiting.tags == ["b"])
        waiting.heard(count: 0, open: [])
        #expect(waiting.asking.isEmpty)
        #expect(waiting.number == 0)
    }

    @Test func `a notification brings its own question, after those that waited longer`() {
        var waiting = waiting("a")
        var message = question("b")
        (message.count, message.open) = (2, ["a", "b"])
        waiting.heard(message)
        #expect(waiting.tags == ["a", "b"])
        message.body = "Changed?\nYes / No"
        waiting.heard(message)
        #expect(waiting.asking.map(\.question) == ["Question a?", "Changed?"])

        // A test from Settings is no question, and says nothing about what waits
        waiting.heard(try! JSONDecoder().decode(Message.self, from: Data(#"{"title":"Board","body":"Alerts work on this device."}"#.utf8)))
        #expect(waiting.tags == ["a", "b"])
    }

    @Test func `it follows the board on the screen`() {
        var waiting = waiting("a", "b", "c")
        waiting.shows(2, items: ["post:b", "post:c"], onItsWay: [])
        #expect(waiting.tags == ["b", "c"])
        #expect(waiting.number == 2)
        // Undone there
        waiting.shows(3, items: ["post:a", "post:b", "post:c"], onItsWay: [])
        #expect(waiting.tags == ["a", "b", "c"])
        // The board has not been told yet what was answered on the widget
        waiting.answered.insert("b")
        waiting.shows(3, items: ["post:a", "post:b", "post:c"], onItsWay: ["b"])
        #expect(waiting.tags == ["a", "c"])
        #expect(waiting.number == 3)
        // One from before it said which
        waiting.shows(1, items: nil, onItsWay: [])
        #expect(waiting.number == 1)
    }

    @Test func `what Board sends the widget is read as it is written`() throws {
        let sent = #"{"count":1,"open":["t"],"questions":[{"title":"shop: claude","body":"Ship it?\nYes / No","item":"post:p","tag":"t","answers":{"to":{"kind":"post","postId":"p","resolve":true,"seen":{"replies":[],"open":true}},"choices":["Yes","No"],"unlock":false}}]}"#
        let open = try JSONDecoder().decode(Board.Open.self, from: Data(sent.utf8))
        let question = try #require(open.questions?.first)
        #expect(question.question == "Ship it?")
        #expect(question.answers?.choices == ["Yes", "No"])
        #expect(question.link?.absoluteString == "bodo://card?item=post:p")
        // One from before the widget
        #expect(try JSONDecoder().decode(Board.Open.self, from: Data(#"{"count":1,"open":["t"]}"#.utf8)).questions == nil)
    }
}

struct FaceTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func faces(_ waiting: Waiting, unsent: [String] = [], reached: Bool = true) -> [(at: Date, face: Face)] {
        Face.timeline(waiting, unsent: unsent, reached: reached, now: now)
    }

    @Test func `after a tap it says so, and then shows the next question`() throws {
        var waiting = waiting("a", "b", asked: now)
        waiting.answered.insert("a")
        waiting.last = .init(text: "Yes", outcome: .sent, at: now - 1)
        let faces = faces(waiting)
        #expect(faces[0].face.told?.outcome == .sent)
        let next = try #require(faces.dropFirst().first)
        #expect(next.at == now + 3)
        #expect(next.face.told == nil)
        #expect(next.face.asking.first?.tag == "b")
        #expect(next.face.number == 1)
        #expect(next.face.note == nil)
    }

    @Test func `what could not be sent keeps being said`() {
        var waiting = waiting("a", asked: now)
        waiting.last = .init(text: "Yes", outcome: .waits, at: now - 60)
        #expect(faces(waiting, unsent: ["Yes"], reached: false).map(\.face.note) == ["“Yes” is waiting to be sent."])
        #expect(faces(waiting, unsent: ["Yes", "No"], reached: false).first?.face.note == "2 answers are waiting to be sent.")
        waiting.last = .init(text: "Yes", outcome: .refused("It was closed."), at: now - 60)
        #expect(faces(waiting).first?.face.note == "“Yes” was not sent.")
    }

    @Test func `it says how old it is, in words that stay true`() throws {
        let fresh = faces(waiting("a", asked: now))
        #expect(fresh.first?.face.note == nil)
        // In case iOS doesn't ask for a new one in time
        #expect(fresh.dropFirst().first?.at == now + 2 * 3600)
        #expect(fresh.dropFirst().first?.face.note == "Last heard from Board 2 hours ago.")

        let old = faces(waiting("a", asked: now - 50 * 60), reached: false)
        #expect(old.prefix(3).map(\.face.note) == ["Last heard from Board 45 minutes ago.", "Last heard from Board an hour ago.", "Last heard from Board 2 hours ago."])
        #expect(old.prefix(3).map(\.at) == [now, now + 10 * 60, now + 70 * 60])
        #expect(old.last?.face.note == "Last heard from Board 7 days ago.")
        #expect(faces(waiting("a", asked: now - 60), reached: false).first?.face.note == nil)
        #expect(faces(Waiting(), reached: false).first?.face.note == "Can’t reach Board.")
    }

    @Test func `its light says how things are, and no connection comes first`() {
        #expect(faces(Waiting(asked: now)).first?.face.light == .connected)
        let asks = faces(waiting("a", asked: now))
        #expect(asks.first?.face.light == (Mark.showsNeedsYou ? .needsYou : .connected))
        // From the moment it says how old it is
        #expect(asks.dropFirst().allSatisfy { $0.face.light == .noConnection })
        #expect(faces(Waiting(), reached: false).first?.face.light == .noConnection)

        // At once when an answer couldn't go out
        var waiting = waiting("a", asked: now)
        #expect(faces(waiting, unsent: ["Yes"], reached: false).first?.face.light == .noConnection)
        waiting.last = .init(text: "Yes", outcome: .waits, at: now - 1)
        #expect(faces(waiting).first?.face.light == .noConnection)
    }
}

struct KeptTests {
    private let file = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString)/kept.json")

    @Test func `two that write at once lose nothing`() async throws {
        let kept = [Kept(file: file, empty: [Int]()), Kept(file: file, empty: [Int]())]
        await withTaskGroup { group in
            for n in 0..<200 { group.addTask { try! kept[n % 2].change { $0.append(n) } } }
        }
        #expect(kept[0].read().sorted() == Array(0..<200))
    }

    @Test func `one that can't be read isn't written over`() throws {
        let kept = Kept(file: file, empty: [Int]())
        try kept.change { $0 = [1] }
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file.path())
        #expect(throws: (any Error).self) { try kept.change { $0.append(2) } }
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path())
        #expect(kept.read() == [1])
    }
}
