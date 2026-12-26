import UIKit
import UserNotifications

/// Notifications for this phone: whether they are on, and the number on the icon.
@MainActor
final class Alerts {
    struct Failure: LocalizedError {
        var errorDescription: String?
    }

    private var server: Board? { Store.board.map { Board(url: $0) } }
    private var registering: [CheckedContinuation<String, any Error>] = []

    /// Nil until it has been asked for once.
    private var wanted: Bool? {
        get { Store.defaults.object(forKey: "alerts") as? Bool }
        set { Store.defaults.set(newValue, forKey: "alerts") }
    }
    /// What Apple calls this phone, and Board too.
    private var endpoint: String? {
        get { Store.defaults.string(forKey: "endpoint") }
        set { Store.defaults.set(newValue, forKey: "endpoint") }
    }

    // MARK: On and off

    /// Whether they are on. Turns them on the first time, and says so to Board again every other time.
    func check(showQuestion: Bool) async -> Bool {
        guard wanted != false else { return false }
        do {
            try await turnOn(showQuestion: showQuestion)
            return true
        } catch {
            // Without a connection nothing has changed
            return wanted == true
        }
    }

    func turnOn(showQuestion: Bool) async throws {
        guard let server else { return }
        Store.showsQuestion = showQuestion
        guard try await server.reachesApp() else {
            throw Failure(errorDescription: "Board has no key from Apple yet. Its README says how to give it one.")
        }
        let center = UNUserNotificationCenter.current()
        let before = await center.notificationSettings().authorizationStatus
        guard try await center.requestAuthorization(options: [.alert, .sound, .badge]) else {
            wanted = false
            // iOS only asks once
            if before == .denied, let settings = URL(string: UIApplication.openNotificationSettingsURLString) {
                await UIApplication.shared.open(settings)
            }
            throw Failure(errorDescription: "Notifications are off for Board in this iPhone’s Settings.")
        }
        let endpoint = "apple:\(try await register())"
        let keys = try PushKeys.savedOrNew()
        try await server.subscribe(
            Board.Phone(
                endpoint: endpoint,
                topic: Bundle.main.bundleIdentifier,
                keys: .init(p256dh: keys.publicKey.base64URL, auth: keys.auth.base64URL),
                showQuestion: showQuestion
            ))
        self.endpoint = endpoint
        wanted = true
    }

    func turnOff() async throws {
        wanted = false
        guard let server, let endpoint else { return }
        try await server.unsubscribe(Board.Phone(endpoint: endpoint))
    }

    func test() async throws {
        guard let server, let endpoint else { throw Failure(errorDescription: "Turn alerts off and on again.") }
        try await server.test(Board.Phone(endpoint: endpoint))
    }

    /// The phone moves to another board, so this one stops sending to it.
    func forget(_ board: URL) {
        if wanted == true { wanted = nil }
        guard let endpoint else { return }
        Task { try? await Board(url: board).unsubscribe(Board.Phone(endpoint: endpoint)) }
    }

    private func register() async throws -> String {
        let patience = Task {
            try await Task.sleep(for: .seconds(15))
            registered(.failure(Failure(errorDescription: "Apple didn’t answer. Try again in a moment.")))
        }
        defer { patience.cancel() }
        return try await withCheckedThrowingContinuation {
            registering.append($0)
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func registered(_ result: Result<String, any Error>) {
        for waiting in registering { waiting.resume(with: result) }
        registering = []
    }

    // MARK: What waits

    /// Something came through Apple, with what waits now.
    func heard(_ info: [AnyHashable: Any]) async {
        let keys = PushKeys.saved()
        guard let message = Message(userInfo: info, keys: keys), message.count != nil else { return }
        Waiting.change { $0.heard(message) }
        await Self.show()
        await Waiting.tidy(open: message.open, keys: keys)
    }

    /// Asks Board what waits, which may have changed without word of it.
    func refresh() async { await Self.refresh() }

    static func refresh() async {
        guard await Waiting.refresh() else { return }
        await show()
        await Waiting.tidy(open: Waiting.saved.open, keys: PushKeys.saved())
    }

    /// The board on the screen knows best.
    func use(count: Int, items: [String]?) async {
        let onItsWay = Set(Kept.answers.read().compactMap(\.tag))
        Waiting.change { $0.shows(count, items: items, onItsWay: onItsWay) }
        await Self.show()
    }

    /// Counts a question as answered from the tap on, or again when Board turned the answer down.
    static func mark(_ tag: String?, answered: Bool, last: Waiting.Last? = nil) async {
        Waiting.change {
            if let tag, answered { $0.answered.insert(tag) } else if let tag { $0.answered.remove(tag) }
            if let last { $0.last = last }
        }
        await show()
    }

    private static func show() async {
        try? await UNUserNotificationCenter.current().setBadgeCount(Waiting.saved.number)
    }
}

extension Data {
    var base64URL: String {
        base64EncodedString().replacing("+", with: "-").replacing("/", with: "_").replacing("=", with: "")
    }
}
