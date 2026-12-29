import Foundation

/// Talks to Board, as its page does.
struct Board: Sendable {
    let url: URL
    var session = URLSession.shared

    struct Failure: LocalizedError {
        var errorDescription: String?
    }

    /// Turns what someone types into the addresses it could mean, best first.
    static func addresses(from typed: String) -> [URL] {
        let typed = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        let whole = typed.contains("://") ? [typed] : ["https://\(typed)", "http://\(typed)"]
        return whole.compactMap { text in
            guard let parts = URLComponents(string: text), ["http", "https"].contains(parts.scheme?.lowercased()),
                let host = parts.host, !host.isEmpty
            else { return nil }
            var root = URLComponents()
            root.scheme = parts.scheme?.lowercased()
            root.host = host.lowercased()
            root.port = parts.port
            root.path = "/"
            return root.url
        }
    }

    enum Check: Int {
        case insecure, nothing, somethingElse, demoIsFull, needsKey, board

        /// The answer to go by, when what was typed could mean more than one address. Without http in it, iOS
        /// turning that down says nothing.
        static func best(of answers: [Check]) -> Check { answers.max { $0.rawValue < $1.rawValue } ?? .nothing }

        /// Why the app can't use that address, which is not about the app.
        var problem: String? {
            switch self {
            case .board: nil
            case .needsKey:
                "That is Board, but on that network it wants a code, which this app can’t use yet. Use its Tailscale address here, or open it in Safari."
            case .somethingElse: "Something answers there, but it isn’t Board."
            case .demoIsFull: "The demo is full right now. Try again later."
            case .insecure: "An iPhone only opens addresses with http on your own network or your tailnet. Use one with https."
            case .nothing:
                "Nothing answers there. Check the address, and that the computer Board runs on is awake. If you use Tailscale, it has to be on, on this iPhone."
            }
        }
    }

    func check() async -> Check {
        let answer: (Data, URLResponse)
        do {
            answer = try await session.data(for: request("api/health", wait: 10))
        } catch {
            return (error as? URLError)?.code == .appTransportSecurityRequiresSecureConnection ? .insecure : .nothing
        }
        return Self.check(answer.1, answer.0)
    }

    static func check(_ response: URLResponse, _ data: Data) -> Check {
        struct Health: Decodable {
            var ok: Bool
            var mcpUrl: String
        }
        if let health = try? JSONDecoder().decode(Health.self, from: data), health.ok, health.mcpUrl.hasSuffix("/mcp") { return .board }
        struct Closed: Decodable { var closed: Bool }
        if (try? JSONDecoder().decode(Closed.self, from: data))?.closed == true { return .demoIsFull }
        // Other things have a sign-in too, so by its own words
        if (response as? HTTPURLResponse)?.statusCode == 401, case .refused(let why) = heard(response, data), why.hasPrefix("Board needs a key") {
            return .needsKey
        }
        return .somethingElse
    }

    // MARK: Answers

    /// What the page sends too: `sendAnswer` in src/web/api.ts.
    struct Sending: Encodable {
        struct Choice: Encodable { var choice: String }
        var key: String
        var seen: Target.Seen?
        var message: String?
        var author: String?
        var source: String?
        var resolve: Bool?
        var action: String?
        var host: String?
        var threadId: String?
        var runId: String?
        var waitName: String?
        var value: Choice?
        var images: [String]?
    }

    static func sending(_ answer: Answer) -> (path: String, body: Sending) {
        let to = answer.to
        var body = Sending(key: answer.key, seen: to.seen)
        switch to.kind {
        case .post:
            body.message = answer.text
            body.author = "you"
            body.source = "human"
            body.resolve = to.resolve ?? true
            return ("api/posts/\(to.postId ?? "")/replies", body)
        case .question:
            body.action = "signal"
            body.runId = to.runId
            body.waitName = to.waitName
            body.value = .init(choice: answer.text)
        case .request:
            body.action = "send"
            body.threadId = to.threadId
            body.message = answer.text
        }
        body.host = to.host
        return ("api/t3/action", body)
    }

    func send(_ answer: Answer, wait: TimeInterval = 12) async -> Heard {
        await heard { try await session.data(for: posting(answer, wait: wait)) }
    }

    private func heard(_ ask: () async throws -> (Data, URLResponse)) async -> Heard {
        guard let (data, response) = try? await ask() else { return .unreachable }
        return Self.heard(response, data)
    }

    func posting(_ answer: Answer, wait: TimeInterval = 60) throws -> URLRequest {
        let (path, body) = Self.sending(answer)
        return try request(path, "POST", body, wait: wait)
    }

    static func heard(_ response: URLResponse, _ data: Data) -> Heard {
        struct Said: Decodable { var error: String? }
        guard let http = response as? HTTPURLResponse else { return .unreachable }
        if (200..<300).contains(http.statusCode) { return .sent }
        let said = try? JSONDecoder().decode(Said.self, from: data)
        // From anything but Board this means that Board isn't there. Its own say why
        if (502...504).contains(http.statusCode), said == nil { return .unreachable }
        return .refused(said?.error ?? "Board turned it down (\(http.statusCode)).")
    }

    func wasSent(_ key: String) async -> Bool? {
        struct Arrived: Decodable { var sent: Bool }
        guard let (data, _) = try? await session.data(for: request("api/sent/\(key)")) else { return nil }
        return (try? JSONDecoder().decode(Arrived.self, from: data))?.sent
    }

    // MARK: From the Share menu

    func agents() async throws -> [Agent] {
        struct There: Decodable { var threads: [Agent] }
        let (data, response) = try await session.data(for: request("api/t3/threads"))
        guard let there = try? JSONDecoder().decode(There.self, from: data) else {
            throw (response as? HTTPURLResponse)?.statusCode == 404
                ? Failure(errorDescription: "Board on your computer is too old for this. Update it there first.") : URLError(.badServerResponse)
        }
        return there.threads
    }

    /// The pictures first, and then the message that they belong to.
    func send(_ parcel: Parcel, from folder: URL, isUp: @Sendable (_ id: String) -> Void) async -> Heard {
        for picture in parcel.pictures where !picture.isUp {
            let file = folder.appending(path: picture.file)
            let heard = await heard { try await session.upload(for: uploading(), fromFile: file) }
            guard heard == .sent else { return heard }
            isUp(picture.id)
        }
        return await heard { try await session.data(for: posting(parcel, wait: 30)) }
    }

    /// For a picture, which goes along as a file.
    func uploading() -> URLRequest {
        var request = request("api/images", wait: 30)
        request.httpMethod = "POST"
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        return request
    }

    func posting(_ parcel: Parcel, wait: TimeInterval = 60) throws -> URLRequest {
        let ids = parcel.pictures.map(\.id)
        var body = Sending(key: parcel.key, message: parcel.text, action: "send", host: parcel.to.host, threadId: parcel.to.id)
        if !ids.isEmpty { body.images = ids }
        return try request("api/t3/action", "POST", body, wait: wait)
    }

    // MARK: Notifications

    struct Open: Decodable {
        var count: Int
        var open: [String]
        /// Left out by a version from before the widget.
        var questions: [Message]?
    }

    func waiting(patience: TimeInterval = 12) async throws -> Open {
        try JSONDecoder().decode(Open.self, from: await data(for: request("api/push/waiting", wait: patience)))
    }

    struct Phone: Encodable {
        struct Keys: Encodable {
            var p256dh: String
            var auth: String
        }
        var endpoint: String
        var topic: String?
        var keys: Keys?
        var showQuestion: Bool?
    }

    struct Push: Decodable {
        /// It has a key from Apple, for a copy that was signed by whoever made that key.
        var app: Bool?
        /// The service it sends through to the copy from TestFlight. Left out by a version from before that.
        var relay: String?
    }

    /// How it sends to the app.
    func push() async throws -> Push {
        try JSONDecoder().decode(Push.self, from: await data(for: request("api/push")))
    }

    func subscribe(_ phone: Phone) async throws {
        _ = try await data(for: request("api/push/subscription", "POST", phone))
    }

    func unsubscribe(_ phone: Phone) async throws {
        _ = try await data(for: request("api/push/subscription", "DELETE", phone))
    }

    func test(_ phone: Phone) async throws {
        _ = try await data(for: request("api/push/test", "POST", phone, wait: 25))
    }

    // MARK: The page

    /// The whole app in one page, or nil when it is still the one called `tag`.
    func page(newerThan tag: String?) async throws -> (html: Data, tag: String?)? {
        var get = request("app.html", wait: 20)
        if let tag { get.setValue(tag, forHTTPHeaderField: "If-None-Match") }
        let (data, response) = try await session.data(for: get)
        guard let http = response as? HTTPURLResponse else { return nil }
        if http.statusCode == 304 { return nil }
        guard http.statusCode == 200, http.mimeType == "text/html" else {
            throw Failure(errorDescription: "Board on your computer is too old for this app. Update it there first.")
        }
        return (data, http.value(forHTTPHeaderField: "ETag"))
    }

    // MARK: -

    private func data(for request: URLRequest) async throws -> Data {
        let answer: (Data, URLResponse)
        do {
            answer = try await session.data(for: request)
        } catch {
            throw Failure(errorDescription: "Could not reach Board.")
        }
        if case .refused(let why) = Self.heard(answer.1, answer.0) { throw Failure(errorDescription: why) }
        guard (answer.1 as? HTTPURLResponse)?.statusCode ?? 0 < 300 else { throw Failure(errorDescription: "Could not reach Board.") }
        return answer.0
    }

    private func request(_ path: String, wait: TimeInterval = 12) -> URLRequest {
        var request = URLRequest(url: url.appending(path: path), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: wait)
        // How Board knows that this is you, and not an agent
        var origin = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        origin.path = ""
        request.setValue(origin.string, forHTTPHeaderField: "Origin")
        return request
    }

    private func request(_ path: String, _ method: String, _ body: some Encodable, wait: TimeInterval = 12) throws -> URLRequest {
        var request = request(path, wait: wait)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        return request
    }
}
