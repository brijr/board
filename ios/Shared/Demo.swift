import Foundation
import UserNotifications

/// The board of made-up agents that anybody can try. The other side is demo/worker.ts.
enum Demo {
    static let home = "demo.board.systems"

    /// An address of its own, so the page, the widget and the Share menu all get to the same board, and
    /// nobody else does. When it was made comes first, because a board there starts over every hour.
    static func address(now: Date = .now) -> URL {
        let began = String(Int(now.timeIntervalSince1970 * 1000), radix: 36)
        let secret = (0..<12).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max)) }.joined()
        return URL(string: "https://\(String(repeating: "0", count: max(0, 8 - began.count)))\(began)\(secret)-\(home)/")!
    }

    static func isDemo(_ board: URL?) -> Bool {
        guard let host = board?.host() else { return false }
        return host == home || host.hasSuffix("-\(home)")
    }
}

// MARK: Notifications

/// The demo sends nothing through Apple. The app asks a question that waits there by itself, so you can see
/// what a notification from Board is like, and answer it.
extension Demo {
    private static let key = "demo"
    /// Those it asked already.
    private static let asked = "demoAsked"

    /// Asks one a moment after you leave, and each of them once.
    static func ask(after wait: TimeInterval = 4) async {
        guard isDemo(Store.board), Store.defaults.bool(forKey: "alerts") else { return }
        let waiting = Waiting.saved.asking
        let before = Store.defaults.stringArray(forKey: asked) ?? []
        // One with buttons, and the newest is what would have come in just now
        guard var message = waiting.last(where: { $0.answers?.choices.isEmpty == false && !before.contains($0.tag ?? "") }), let tag = message.tag
        else { return }
        if !Store.showsQuestion { (message.title, message.body, message.answers) = ("Board", "Has a question for you.", nil) }
        guard let data = try? JSONEncoder().encode(message) else { return }

        let plain = UNMutableNotificationContent()
        plain.sound = .default
        plain.userInfo = [key: data]
        let content = await message.unwrapped(from: plain, keys: nil)
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: wait, repeats: false)
        guard (try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: tag, content: content, trigger: trigger))) != nil
        else { return }
        Store.defaults.set(before.filter { old in waiting.contains { $0.tag == old } } + [tag], forKey: asked)
    }

    /// What one of those says. A real board scrambles what it sends, so there this counts for nothing.
    static func message(in userInfo: [AnyHashable: Any], on board: URL? = Store.board) -> Message? {
        guard isDemo(board), let data = userInfo[key] as? Data else { return nil }
        return try? JSONDecoder().decode(Message.self, from: data)
    }
}
