import Foundation

/// Something on its way from this phone to Board.
protocol Outgoing: Codable, Sendable {
    /// What Board knows it by, so it counts once however often it is sent.
    var key: String { get }
    /// When it was tapped, in milliseconds.
    var at: Double { get }
}

extension Outgoing {
    static func milliseconds(_ date: Date) -> Double { (date.timeIntervalSince1970 * 1000).rounded(.down) }
    var age: Duration { .milliseconds(Date.now.timeIntervalSince1970 * 1000 - at) }

    /// The same shape as `newSendKey` in src/web/api.ts: when it was, and 8 random bytes.
    static func newKey(_ now: Date) -> String {
        let time = String(Int(now.timeIntervalSince1970 * 1000), radix: 36)
        let random = (0..<8).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max)) }.joined()
        return String(repeating: "0", count: max(0, 9 - time.count)) + time + random
    }
}

/// What became of one try.
enum Heard: Equatable, Sendable {
    case sent
    /// Board never answered, so it may or may not have arrived.
    case unreachable
    /// Board turned it down, with its reason.
    case refused(String)
}

/// Keeps things on this phone until Board has them, by the rules of src/web/queue.ts: each goes out under
/// the key it got at the tap, oldest first, by itself for 12 hours and no longer. Two of these can share a
/// file, also from two processes. Both may then send the same thing, which its key makes one.
actor Outbox<Item: Outgoing> {
    static var keep: TimeInterval { 12 * 3600 }

    private let kept: Kept<[Item]>
    /// Those that wouldn't go into the file, on a full phone.
    private var unkept: [Item] = []
    private let send: @Sendable (Item) async -> Heard
    /// Whether Board has one, or nil when it can't be asked.
    private let wasSent: @Sendable (Item) async -> Bool?
    private let now: @Sendable () -> Date
    private var going: Set<String> = []

    init(
        file: URL,
        send: @escaping @Sendable (Item) async -> Heard,
        wasSent: @escaping @Sendable (Item) async -> Bool?,
        now: @escaping @Sendable () -> Date = { .now }
    ) {
        kept = Kept(file: file, empty: [])
        self.send = send
        self.wasSent = wasSent
        self.now = now
    }

    var waiting: [Item] { kept.read() + unkept }

    /// Keeps one. Call before it is first sent.
    func add(_ item: Item) {
        do { try kept.change { $0.append(item) } } catch { unkept.append(item) }
    }

    /// Tries one, and lets go of it unless Board can't be reached.
    func deliver(_ key: String) async -> Heard {
        guard let item = waiting.first(where: { $0.key == key }), !going.contains(key) else { return .unreachable }
        going.insert(key)
        defer { going.remove(key) }
        let heard = abs(now().timeIntervalSince1970 - item.at / 1000) > Self.keep ? await lookUp(item) : await send(item)
        if heard == .unreachable { return heard }
        // Another one dealt with it meanwhile, and has said so
        return remove([key]) ? heard : .sent
    }

    /// Tries all that wait, until one can't be sent.
    func flush() async -> [(Item, Heard)] {
        var done: [(Item, Heard)] = []
        for item in waiting.sorted(by: { $0.at < $1.at }) where !going.contains(item.key) {
            // Another one got it there meanwhile
            guard waiting.contains(where: { $0.key == item.key }) else { continue }
            let heard = await deliver(item.key)
            // The rest would wait as well
            if heard == .unreachable { break }
            done.append((item, heard))
        }
        return done
    }

    /// False when none of them were still here.
    @discardableResult
    func remove(_ keys: Set<String>) -> Bool {
        let before = unkept.count
        unkept.removeAll { keys.contains($0.key) }
        let removed = try? kept.change { items in
            let before = items.count
            items.removeAll { keys.contains($0.key) }
            return items.count < before
        }
        return removed ?? true || unkept.count < before
    }

    /// Too old to go out by itself, but it may have arrived without word of that getting back.
    private func lookUp(_ item: Item) async -> Heard {
        switch await wasSent(item) {
        case true?: .sent
        case false?: .refused("That was over 12 hours ago, so it didn’t go out by itself.")
        case nil: .unreachable
        }
    }
}
