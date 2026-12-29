import Foundation

/// The service that passes notifications on to Apple, for the copy of the app that TestFlight has. Only
/// whoever signed a copy can send to it, so for yours that is you, and it never talks to this. The other
/// side is in relay/.
struct Relay: Sendable {
    let url: URL
    var session = URLSession.shared

    /// The one this copy was built for, if any. A board can't name another, so nobody else is told what
    /// Apple calls this phone.
    static let ours: Relay? = {
        guard let host = Bundle.main.object(forInfoDictionaryKey: "BodoRelay") as? String else { return nil }
        return Relay(host: host)
    }()

    init?(host: String, session: URLSession = .shared) {
        guard !host.isEmpty, let url = URL(string: "https://\(host)"), url.host() == host else { return nil }
        self.url = url
        self.session = session
    }

    var host: String { url.host() ?? "" }

    /// Whether this is what a board sends through.
    func isAt(_ address: String?) -> Bool {
        guard let address, let other = URL(string: address) else { return false }
        return other.scheme == "https" && other.host() == host && other.port == nil
    }

    struct Failure: LocalizedError, Equatable {
        var errorDescription: String?
        /// It may work later.
        var passes = false
    }

    private struct Asking: Encodable {
        var token: String
        var topic: String?
        var pass: String?
    }

    /// A pass for a board to send with, or the one that it `has` as long as that is good.
    func pass(for token: String, topic: String, has: String?) async throws -> String {
        struct Given: Decodable { var pass: String }
        let data = try await ask("POST", Asking(token: token, topic: topic, pass: has))
        guard let given = try? JSONDecoder().decode(Given.self, from: data) else { throw Self.away(host) }
        return given.pass
    }

    /// Nothing can be sent with that pass anymore, nor with those before it.
    func withdraw(_ pass: Pass) async throws {
        _ = try await ask("DELETE", Asking(token: pass.token, pass: pass.text))
    }

    private static func away(_ host: String) -> Failure {
        Failure(errorDescription: "\(host), which passes notifications on, can’t be reached. Try again in a moment.", passes: true)
    }

    private func ask(_ method: String, _ asking: Asking) async throws -> Data {
        var request = URLRequest(url: url.appending(path: "v1/pass"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // Says no more than it has to
        request.setValue("board", forHTTPHeaderField: "User-Agent")
        request.setValue("en", forHTTPHeaderField: "Accept-Language")
        request.httpBody = try JSONEncoder().encode(asking)
        guard let (data, response) = try? await session.data(for: request), let http = response as? HTTPURLResponse
        else { throw Self.away(host) }
        switch http.statusCode {
        case 200..<300: return data
        case 429: throw Failure(errorDescription: "Too many phones ask \(host) right now. Try again in a minute.", passes: true)
        case 500...: throw Self.away(host)
        default:
            struct Said: Decodable { var reason: String }
            // It has a reason. Without one, something else stands in its place
            guard let reason = (try? JSONDecoder().decode(Said.self, from: data))?.reason else { throw Self.away(host) }
            throw Failure(errorDescription: "\(host) can’t send to this copy of the app (\(reason)).")
        }
    }
}

/// What a board sends with, instead of what Apple calls this phone.
struct Pass: Codable, Equatable, Sendable {
    var text: String
    /// What Apple called this phone then. It takes both to give the pass back.
    var token: String
    var asked = Date.now
}

/// The pass this phone has, and those on their way back.
@MainActor
struct Passes {
    let relay: Relay
    var defaults = Store.defaults

    private(set) var current: Pass? {
        get { read("pass") }
        nonmutating set { write(newValue, "pass") }
    }
    private(set) var leaving: [Pass] {
        get { read("leavingPasses") ?? [] }
        nonmutating set { write(newValue.isEmpty ? nil : newValue, "leavingPasses") }
    }

    /// Asks once a day, which is also how one gets renewed before it runs out.
    func pass(for token: String, topic: String, now: Date = .now) async throws -> String {
        let has = current.flatMap { $0.token == token ? $0 : nil }
        if let has, abs(now.timeIntervalSince(has.asked)) < 24 * 3600 { return has.text }
        do {
            let text = try await relay.pass(for: token, topic: topic, has: has?.text)
            current = Pass(text: text, token: token, asked: now)
            return text
        } catch {
            // The one it has goes on working
            guard let has else { throw error }
            return has.text
        }
    }

    /// Whether nobody has asked for so long that it might run out.
    func isOld(now: Date = .now) -> Bool {
        guard let current else { return false }
        return abs(now.timeIntervalSince(current.asked)) > 7 * 24 * 3600
    }

    /// The board isn't to send with it anymore. That is so once `returnAll` got through.
    func giveBack() {
        guard let pass = current else { return }
        leaving.append(pass)
        current = nil
    }

    /// Tells the service of those that it hasn't heard of yet, which takes a connection.
    func returnAll() async {
        for pass in leaving {
            do {
                try await relay.withdraw(pass)
            } catch let failure as Relay.Failure where !failure.passes {
                // It wants nothing to do with that one, now or later
            } catch {
                return
            }
            leaving.removeAll { $0 == pass }
        }
    }

    private func read<T: Decodable>(_ name: String) -> T? {
        defaults.data(forKey: name).flatMap { try? JSONDecoder().decode(T.self, from: $0) }
    }

    private func write(_ value: (some Encodable)?, _ name: String) {
        defaults.set(value.flatMap { try? JSONEncoder().encode($0) }, forKey: name)
    }
}
