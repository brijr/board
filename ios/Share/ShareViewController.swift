import SwiftUI
import UIKit

/// Board in the Share menu.
final class ShareViewController: UIViewController {
    private let draft = Draft()
    private var isSent = false

    /// The sheet that is open. iOS can use one process for several, one after the other.
    private static weak var open: ShareViewController?
    private static var sending = 0

    /// Ends the process once no sheet needs it. While it is there, also asleep, iOS tells it how the rest
    /// went. Without it iOS wakes the app for that, which then sends what is left.
    private static func leave() {
        if open == nil { exit(0) }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        Self.open = self
        let sheet = UIHostingController(
            rootView: ShareSheet(draft: draft, cancel: { [weak self] in self?.cancel() }, send: { [weak self] in self?.send() }))
        addChild(sheet)
        sheet.view.frame = view.bounds
        sheet.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(sheet.view)
        sheet.didMove(toParent: self)

        let items = extensionContext?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
        Task { await draft.load(items) }
        Task { await draft.findAgents() }
    }

    private func cancel() {
        draft.throwAway()
        Self.open = nil
        extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
    }

    /// The sheet closes at once, and iOS leaves this running for a little while.
    private func send() {
        // A second tap may come before the sheet is gone
        guard !isSent, let parcel = draft.packed() else { return }
        isSent = true
        Self.open = nil
        Self.sending += 1
        let parcels = Parcels()
        parcels.use(session: "\(Bundle.main.bundleIdentifier!).parcels.\(UUID().uuidString)")
        Task {
            // On the phone before anything else
            await parcels.queue.add(parcel)
            let isOver = DispatchSemaphore(value: 0)
            ProcessInfo.processInfo.performExpiringActivity(withReason: "Sending to an agent") { isEnding in
                guard isEnding else { return isOver.wait() }
                // Told so while the first one still waits
                DispatchQueue.main.async { Self.leave() }
                isOver.signal()
            }
            extensionContext?.completeRequest(returningItems: nil)
            await parcels.send(parcel)
            isOver.signal()
            Self.sending -= 1
            if Self.sending == 0 { Self.leave() }
        }
    }
}
