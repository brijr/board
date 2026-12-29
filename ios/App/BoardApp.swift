import SwiftUI

@main
struct BoardApp: App {
    @UIApplicationDelegateAdaptor private var delegate: AppDelegate

    var body: some Scene {
        WindowGroup {
            RootView(app: delegate.app)
        }
    }
}

struct RootView: View {
    @Bindable var app: AppModel
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            if let page = app.page {
                PageView(page: page) { app.changing = true }
            } else {
                SetupView(app: app)
            }
        }
        .sheet(isPresented: $app.changing) { SetupView(app: app, current: app.page?.board) }
        .preferredColorScheme(app.scheme)
        .onOpenURL { app.open($0) }
        .onChange(of: phase, initial: true) {
            if phase == .active { app.becameActive() }
        }
    }
}

/// What the parts of the app share.
@MainActor @Observable
final class AppModel {
    private(set) var page: Page?
    /// The sheet to change the address is open.
    var changing = false
    /// An address from a link. Nothing happens with it until you tap Connect.
    var offered: String?
    private(set) var scheme: ColorScheme?

    @ObservationIgnored let alerts = Alerts()
    @ObservationIgnored let answers = Answers()
    /// The question a tapped notification is about, until the page asks for it.
    @ObservationIgnored private var item: String?
    /// Notifications were turned on while the page wasn't looking.
    @ObservationIgnored private var alertsChanged = false

    init() {
        scheme = Self.scheme(Store.defaults.string(forKey: "theme"))
        if let board = Store.board { page = Page(board: board, bridge: Bridge(app: self)) }
    }

    func connect(to board: URL) {
        changing = false
        offered = nil
        // One that only this phone knows
        let board = board.host() == Demo.home ? Demo.address() : board
        guard board != page?.board else { return }
        if let old = page?.board { alerts.forget(old) }
        Store.board = board
        Waiting.saved = Waiting()
        SavedPage.remove()
        let page = Page(board: board, bridge: Bridge(app: self))
        self.page = page
        page.open()
        answers.boardChanged()
    }

    /// `bodo://connect?url=…`, which a board's Settings can show, or `bodo://card?item=…` from the widget.
    func open(_ link: URL) {
        let query = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems
        if link.host() == "card" { return show(item: query?.first { $0.name == "item" }?.value) }
        guard link.host() == "connect", let url = query?.first(where: { $0.name == "url" })?.value,
            let board = Board.addresses(from: url).first, board != page?.board
        else { return }
        offered = board.absoluteString
        if page != nil { changing = true }
    }

    func becameActive() {
        page?.open()
        page?.nudge()
        Task {
            // The page takes over those of its board, and shows them
            await answers.flush(leaving: page?.isShown == true ? page?.board : nil)
            await alerts.refresh()
            if await alerts.returned() {
                alertsChanged = true
                page?.nudge()
            }
        }
    }

    // MARK: For the page

    func show(item: String?) {
        guard let item else { return }
        self.item = item
        page?.nudge()
    }

    func take() async -> Handover {
        // Woken for a notification, the page is stopped again before it could send anything
        guard UIApplication.shared.applicationState == .active else { return Handover(item: nil, answers: []) }
        defer { (item, alertsChanged) = (nil, false) }
        let board = page?.board
        return Handover(item: item, answers: await answers.queue.waiting.filter { $0.board == board }, alerts: alertsChanged)
    }

    func use(theme: String?) {
        Store.defaults.set(theme, forKey: "theme")
        scheme = Self.scheme(theme)
    }

    private static func scheme(_ theme: String?) -> ColorScheme? {
        switch theme {
        case "light": .light
        case "dark": .dark
        default: nil
        }
    }
}

struct Handover: Encodable {
    var item: String?
    var answers: [Answer]
    /// The page has to ask again whether notifications are on.
    var alerts = false
}
