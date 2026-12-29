import UIKit
import UserNotifications
import WidgetKit

final class AppDelegate: NSObject, UIApplicationDelegate {
    let app = AppModel()
    private let parcels = Parcels()

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        parcels.use(session: "\(Bundle.main.bundleIdentifier!).parcels")
        keepExtensionsCurrent()
        return true
    }

    /// The board on the screen says what it shows. The widget is on the screen once that is gone.
    private func keepExtensionsCurrent() {
        let center = NotificationCenter.default
        center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.sayUnread()
                Task { await self?.parcels.flush() }
            }
            guard Waiting.saved.last != nil else { return }
            Waiting.change { $0.last = nil }
            WidgetCenter.shared.reloadAllTimelines()
        }
        center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated {
                let task = UIApplication.shared.beginBackgroundTask()
                Task {
                    // The board sends what could still be undone as it goes
                    try? await Task.sleep(for: .seconds(1))
                    await Alerts.refresh()
                    await Demo.ask()
                    // So the Share menu has them at once
                    _ = try? await Agent.refresh()
                    UIApplication.shared.endBackgroundTask(task)
                }
            }
        }
    }

    /// Something didn't arrive, and with notifications off there was no way to say so.
    private func sayUnread() {
        let window = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
        guard var top = window?.rootViewController, let word = Say.unread() else { return }
        while let next = top.presentedViewController { top = next }
        let alert = UIAlertController(title: word.title, message: word.body, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        top.present(alert, animated: true)
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        app.alerts.registered(.success(token.map { String(format: "%02x", $0) }.joined()))
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        app.alerts.registered(.failure(error))
    }

    /// Every notification wakes the app for a moment, and so does word that a question has closed.
    func application(_ application: UIApplication, didReceiveRemoteNotification info: [AnyHashable: Any]) async
        -> UIBackgroundFetchResult
    {
        await app.alerts.heard(info)
        await app.answers.flush()
        await parcels.flush()
        await app.alerts.renew()
        return .newData
    }

    func application(
        _ application: UIApplication, handleEventsForBackgroundURLSession id: String,
        completionHandler done: @escaping () -> Void
    ) {
        if id == Answers.session { app.answers.later.whenDelivered = done } else { parcels.use(session: id, whenDelivered: done) }
    }
}

extension AppDelegate: UNUserNotificationCenterDelegate {
    /// The page shows a question itself while Board is open.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler show: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let message = Message(userInfo: notification.request.content.userInfo, keys: PushKeys.saved())
        show(message?.item == nil ? [.banner, .list, .sound] : [])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler done: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let message = Message(userInfo: info, keys: PushKeys.saved())
        let text = message?.answers?.text(for: response)
        let item = message?.item ?? info["item"] as? String
        nonisolated(unsafe) let done = done
        Task { @MainActor in
            if let text, let message, let to = message.answers?.to {
                await app.answers.give(Answer(text: text, message: message, to: to))
            } else {
                app.show(item: item)
            }
            done()
        }
    }
}
