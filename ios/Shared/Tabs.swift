import Foundation

/// What the page wants in the tab bar, which the app draws over it. The page knows which tab is picked
/// and how many questions wait. The other side is src/web/tabs.ts.
///
/// App and page can be of different ages, so neither counts on the other. The page is told before it
/// starts that the app has a bar, and one that never was keeps its own. The bar shows only for a page
/// that sent a `Tabs`, which one from before this never does.
struct Tabs: Equatable, Sendable {
    enum Tab: String, CaseIterable, Sendable { case home, search, settings }

    /// None for one this app doesn't know, which leaves the others to tap.
    var current: Tab?
    /// Marked on Home. The page leaves it at none while you are there.
    var waiting: Int
    var isShown: Bool

    init(_ message: [String: Any]) {
        current = (message["current"] as? String).flatMap(Tab.init)
        waiting = message["waiting"] as? Int ?? 0
        isShown = message["shown"] as? Bool ?? false
    }

    /// Runs before anything of the page does. Board's first name stays in it, for a page or an app from
    /// before the new one.
    static let announce = "window.bodoTabs = true"

    static func tapped(_ tab: Tab) -> String {
        "window.dispatchEvent(new CustomEvent('bodo:tab', { detail: '\(tab.rawValue)' }))"
    }
}
