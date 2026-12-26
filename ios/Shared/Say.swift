import Foundation
import UserNotifications

/// Word of something that was sent, for when Board isn't on the screen.
struct Say {
    /// How the person hears of it. Tests listen in here.
    var this: @MainActor (_ title: String, _ body: String, _ id: String, _ hasToBeRead: Bool) async -> Void = {
        await Say.this($0, $1, id: $2, hasToBeRead: $3)
    }
    var takeBack: @MainActor (_ id: String) -> Void = { Say.takeBack($0) }

    /// Board opens at `item`. A later one with the same `id` takes its place. One that has to be read is
    /// kept for when Board opens, where notifications are off.
    static func this(_ title: String, _ body: String, id: String, item: String? = nil, hasToBeRead: Bool = false) async {
        let center = UNUserNotificationCenter.current()
        guard await center.notificationSettings().authorizationStatus.shows else {
            if hasToBeRead { Store.defaults.set(["title": title, "body": body], forKey: "unread") }
            return
        }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        if let item { content.userInfo = ["item": item] }
        try? await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    static func takeBack(_ id: String) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [id])
    }

    /// What couldn't be shown, once.
    static func unread() -> (title: String, body: String)? {
        guard let kept = Store.defaults.dictionary(forKey: "unread") as? [String: String] else { return nil }
        Store.defaults.removeObject(forKey: "unread")
        return (kept["title"] ?? "", kept["body"] ?? "")
    }
}

extension UNAuthorizationStatus {
    fileprivate var shows: Bool {
        switch self {
        case .authorized, .provisional, .ephemeral: true
        default: false
        }
    }
}
