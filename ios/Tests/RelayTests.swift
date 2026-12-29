import Foundation
import Testing

/// Stands in for the service in relay/, and for a board.
private final class FakeService: URLProtocol, @unchecked Sendable {
    struct State {
        var isThere = true
        var answer: (Int, [String: Any])?
        var asked: [(method: String, body: [String: String])] = []
        var made = 0
    }
    nonisolated(unsafe) private static var states: [String: State] = [:]
    private static let lock = NSLock()
    static func with<T>(_ host: String, _ body: (inout State) -> T) -> T {
        lock.withLock { body(&states[host, default: State()]) }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        let body = request.httpBody ?? request.httpBodyStream.map(Self.all) ?? Data()
        let method = request.httpMethod!
        let (status, said) = Self.with(url.host()!) { state -> (Int, [String: Any]) in
            guard state.isThere else { return (0, [:]) }
            state.asked.append((method, (try? JSONDecoder().decode([String: String].self, from: body)) ?? [:]))
            if let answer = state.answer { return answer }
            guard method == "POST" else { return (200, ["ok": true]) }
            state.made += 1
            return (201, ["pass": "pass\(state.made)"])
        }
        guard status > 0 else { return client!.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost)) }
        client!.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: said))
        client!.urlProtocolDidFinishLoading(self)
    }

    private static func all(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while case let n = stream.read(&buffer, maxLength: buffer.count), n > 0 { data.append(contentsOf: buffer[..<n]) }
        return data
    }
}

@MainActor
struct RelayTests {
    private let host = "\(UUID().uuidString.lowercased()).example.com"
    private let suite = UUID().uuidString
    private let now = Date.now

    private var session: URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FakeService.self]
        return URLSession(configuration: config)
    }
    private func passes() throws -> Passes {
        Passes(relay: try #require(Relay(host: host, session: session)), defaults: try #require(UserDefaults(suiteName: suite)))
    }
    private func service<T>(_ body: (inout FakeService.State) -> T) -> T { FakeService.with(host, body) }
    private func days(_ n: Double) -> Date { now.addingTimeInterval(n * 24 * 3600) }

    @Test func `it asks for a pass once a day, and shows the one it has`() async throws {
        let passes = try passes()
        #expect(try await passes.pass(for: "aa", topic: "app", now: now) == "pass1")
        #expect(try await passes.pass(for: "aa", topic: "app", now: days(0.9)) == "pass1")
        #expect(service { $0.asked.count } == 1)
        #expect(!passes.isOld(now: days(6)))
        #expect(passes.isOld(now: days(8)))
        #expect(try await passes.pass(for: "aa", topic: "app", now: days(8)) == "pass2")
        #expect(!passes.isOld(now: days(8)))
        #expect(service { $0.asked.map(\.body) } == [["token": "aa", "topic": "app"], ["token": "aa", "topic": "app", "pass": "pass1"]])
        // Apple has another name for this phone now
        #expect(try await passes.pass(for: "bb", topic: "app", now: days(8)) == "pass3")
        #expect(service { $0.asked.last?.body } == ["token": "bb", "topic": "app"])
        #expect(try self.passes().current?.text == "pass3")
    }

    @Test func `without the service the pass it has goes on working, and without one it says why`() async throws {
        let passes = try passes()
        service { $0.isThere = false }
        await #expect(throws: Relay.Failure(errorDescription: "\(host), which passes notifications on, can’t be reached. Try again in a moment.", passes: true)) {
            try await passes.pass(for: "aa", topic: "app", now: now)
        }
        service { $0.isThere = true }
        _ = try await passes.pass(for: "aa", topic: "app", now: now)
        for answer in [(503, ["reason": "NotWorking"]), (429, ["reason": "TooManyNewPhones"]), (403, ["reason": "NotThisApp"]), (200, ["hm": "?"])] {
            service { $0.answer = answer }
            #expect(try await passes.pass(for: "aa", topic: "app", now: days(2)) == "pass1")
        }
        service { $0.answer = (403, ["reason": "NotThisApp"]) }
        await #expect(throws: Relay.Failure(errorDescription: "\(host) can’t send to this copy of the app (NotThisApp).")) {
            try await passes.pass(for: "bb", topic: "app", now: days(2))
        }
    }

    @Test func `a pass goes back once the service can be reached`() async throws {
        let passes = try passes()
        _ = try await passes.pass(for: "aa", topic: "app", now: now)
        service { $0.isThere = false }
        passes.giveBack()
        #expect(passes.current == nil)
        await passes.returnAll()
        #expect(passes.leaving.map(\.text) == ["pass1"])
        // Turned on again meanwhile
        service { $0.isThere = true }
        _ = try await passes.pass(for: "aa", topic: "app", now: now)
        // As Cloudflare says when the service is closed for a while
        for status in [503, 403] {
            service { $0.answer = (status, [:]) }
            await passes.returnAll()
            #expect(passes.leaving.count == 1)
        }
        service { $0.answer = nil }
        await passes.returnAll()
        #expect(passes.leaving.isEmpty)
        #expect(passes.current?.text == "pass2")
        let last = service { $0.asked.last }
        #expect(last?.method == "DELETE")
        #expect(last?.body == ["token": "aa", "pass": "pass1"])
        // Or it never wants to hear of it
        passes.giveBack()
        service { $0.answer = (403, ["reason": "NotYourPass"]) }
        await passes.returnAll()
        #expect(passes.leaving.isEmpty)
    }

    @Test func `only the service this copy was built for hears from it`() throws {
        let relay = try #require(Relay(host: "push.example.com"))
        #expect(relay.isAt("https://push.example.com"))
        for other in [nil, "", "http://push.example.com", "https://push.example.com.evil.test", "https://push.example.com:8443", "https://evil.test/push.example.com"] {
            #expect(!relay.isAt(other), "\(other ?? "none")")
        }
        #expect(Relay(host: "") == nil)
        #expect(Relay(host: "push.example.com/path") == nil)
        // This one wasn't built for any
        #expect(Relay.ours == nil)
    }

    @Test func `how a board sends, whatever its version`() async throws {
        let board = Board(url: try #require(URL(string: "https://\(host)/")), session: session)
        let says: [([String: Any], Bool?, String?)] = [
            (["publicKey": "x"], nil, nil),
            (["publicKey": "x", "app": true], true, nil),
            (["publicKey": "x", "app": false, "relay": "https://push.example.com"], false, "https://push.example.com"),
        ]
        for (said, app, relay) in says {
            service { $0.answer = (200, said) }
            let push = try await board.push()
            #expect(push.app == app)
            #expect(push.relay == relay)
        }
    }

    @Test func `it says what is wrong with an address`() throws {
        func check(_ status: Int, _ body: String) throws -> Board.Check {
            let url = try #require(URL(string: "https://board.example.com/api/health"))
            let response = try #require(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
            return Board.check(response, Data(body.utf8))
        }
        #expect(try check(200, #"{"ok":true,"host":"studio","mcpUrl":"https://board.example.com/mcp"}"#) == .board)
        #expect(try check(401, #"{"error":"Board needs a key from this network. Send it as `Authorization: Bearer board_...`."}"#) == .needsKey)
        #expect(try check(401, #"{"error":"Unauthorized"}"#) == .somethingElse)
        #expect(try check(200, "<html>") == .somethingElse)
        #expect(try check(503, #"{"error":"The demo is full right now. Try again later.","closed":true}"#) == .demoIsFull)
        #expect(try check(503, #"{"error":"Board is starting."}"#) == .somethingElse)
        #expect(Board.Check.board.problem == nil)
        // "bord.example.com" with https and then http, and an address that was typed with http
        #expect(Board.Check.best(of: [.nothing, .insecure]) == .nothing)
        #expect(Board.Check.best(of: [.insecure]) == .insecure)
        #expect(Board.Check.best(of: [.nothing, .needsKey]) == .needsKey)
        #expect(Board.Check.best(of: []) == .nothing)
    }
}
