import SwiftUI
import WebKit

/// The page as Board last sent it. It opens at once and without a connection, for any address: a web
/// view only gives that to addresses the app was built with.
enum SavedPage {
    private static let file = URL.applicationSupportDirectory.appending(path: "page.html")

    static var html: Data? { try? Data(contentsOf: file) }

    /// Fetches it if there is a newer one.
    static func refresh(from board: URL) async throws {
        let tag = html == nil ? nil : Store.defaults.string(forKey: "page")
        guard let new = try await Board(url: board).page(newerThan: tag) else { return }
        try FileManager.default.createDirectory(at: .applicationSupportDirectory, withIntermediateDirectories: true)
        // Without a name first, so the two can't get mixed up
        Store.defaults.removeObject(forKey: "page")
        try new.html.write(to: file, options: .atomic)
        Store.defaults.set(new.tag, forKey: "page")
    }

    static func remove() {
        Store.defaults.removeObject(forKey: "page")
        try? FileManager.default.removeItem(at: file)
    }
}

/// The board on the screen.
@MainActor @Observable
final class Page: NSObject {
    let board: URL
    private(set) var isShown = false
    /// Why there is nothing to show.
    private(set) var problem: String?

    /// What the page put in the tab bar. None until it has said so.
    @ObservationIgnored var tabs: Tabs? {
        // On a page that just opened it is simply there
        didSet { tabBar.show(tabs, animated: oldValue != nil && tabs != nil) }
    }

    @ObservationIgnored let webView: WebView
    @ObservationIgnored private(set) lazy var tabBar = TabBar { [weak self] in
        // Or no keyboard comes up for Search
        self?.webView.becomeFirstResponder()
        self?.webView.evaluateJavaScript(Tabs.tapped($0))
    }
    @ObservationIgnored private var opening = false

    init(board: URL, bridge: Bridge) {
        self.board = board
        webView = WebView(bridge: bridge)
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
    }

    /// Shows the board, unless it is there already.
    func open() {
        guard !isShown, !opening else { return }
        if SavedPage.html != nil {
            show()
            // For the next time. The page itself says when there is something newer
            Task { try? await SavedPage.refresh(from: board) }
        } else {
            reload()
        }
    }

    /// Gets the page anew if it has changed, or shows the saved one again.
    func reload() {
        guard !opening else { return }
        opening = true
        problem = nil
        Task {
            defer { opening = false }
            do {
                try await SavedPage.refresh(from: board)
            } catch {
                if SavedPage.html == nil {
                    let unreachable = "Check that the computer Board runs on is awake. If you use Tailscale, it has to be on, on this iPhone."
                    problem = error is URLError ? unreachable : error.localizedDescription
                    return
                }
            }
            show()
        }
    }

    /// Tells the page to come and take what the app has for it. An older page only knows this name.
    func nudge() {
        guard isShown else { return }
        webView.evaluateJavaScript("window.dispatchEvent(new Event('bodo:app'))")
    }

    private func show() {
        guard let html = SavedPage.html else { return }
        let response = URLResponse(url: board, mimeType: "text/html", expectedContentLength: html.count, textEncodingName: "utf-8")
        isShown = true
        webView.loadSimulatedRequest(URLRequest(url: board), response: response, responseData: html)
        // Until this page says what goes in it. The first time this makes the bar, while the page loads
        tabs = nil
    }
}

extension Page: WKNavigationDelegate, WKUIDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if let frame = action.targetFrame, !frame.isMainFrame { return .allow }
        if action.targetFrame != nil, url.scheme == board.scheme, url.host() == board.host(), url.port == board.port, url.path() == "/" {
            if action.navigationType != .reload { return .allow }
            reload()
            return .cancel
        }
        // Everything else belongs in a browser, or in the app it is for
        await UIApplication.shared.open(url)
        return .cancel
    }

    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for action: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = action.request.url { UIApplication.shared.open(url) }
        return nil
    }

    /// The last word of the page before this one can still come in while it opens.
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        tabs = nil
    }

    /// iOS takes the page's memory back when it runs short.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        show()
    }
}

final class WebView: WKWebView {
    init(bridge: Bridge) {
        let config = WKWebViewConfiguration()
        // Board's first name, by which every page looks for the app
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "bodo")
        // Bounces at both ends, which the page leaves out for browsers
        let style = "html, body { overscroll-behavior-y: auto !important }"
        let bounce = "document.head.append(Object.assign(document.createElement('style'), { textContent: '\(style)' }))"
        config.userContentController.addUserScript(WKUserScript(source: bounce, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        config.userContentController.addUserScript(WKUserScript(source: Tabs.announce, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.allowsInlineMediaPlayback = true
        super.init(frame: .zero, configuration: config)
        allowsLinkPreview = false
        // Its own color shows until the page has painted
        isOpaque = false
        backgroundColor = UIColor(resource: .background)
        underPageBackgroundColor = UIColor(resource: .background)
        // The page keeps clear of the edges itself
        scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        isInspectable = true
        #endif
    }

    required init?(coder: NSCoder) { nil }

    /// No bar with arrows over the keyboard.
    override var inputAccessoryView: UIView? { nil }
}

struct PageView: View {
    let page: Page
    let change: () -> Void

    var body: some View {
        ZStack {
            Color(.background)
            if let problem = page.problem {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Can’t reach Board").font(.title2.weight(.semibold))
                    Text(problem).foregroundStyle(.secondary)
                    HStack(spacing: 12) {
                        Button("Try again") { page.reload() }.buttonStyle(.borderedProminent)
                        Button("Change address", action: change).buttonStyle(.bordered)
                    }
                    .controlSize(.large)
                    .padding(.top, 12)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
            } else if page.isShown {
                Board(page: page)
            } else {
                ProgressView()
            }
        }
        .ignoresSafeArea()
    }

    private struct Board: UIViewRepresentable {
        let page: Page

        func makeUIView(context: Context) -> UIView {
            let view = UIView()
            let web = page.webView
            web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            let bar = page.tabBar
            bar.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(web)
            view.addSubview(bar)
            let edge = UIScrollEdgeElementContainerInteraction()
            edge.scrollView = web.scrollView
            edge.edge = .bottom
            bar.addInteraction(edge)
            NSLayoutConstraint.activate([
                bar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                bar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                bar.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            ])
            return view
        }

        func updateUIView(_ view: UIView, context: Context) {}
    }
}
