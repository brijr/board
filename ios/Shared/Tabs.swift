import Foundation

/// What the page wants in the tab bar, which the app draws over it. The page knows which tab is picked,
/// how many questions wait and how many tasks are new. The other side is src/web/tabs.ts.
///
/// App and page can be of different ages, so neither counts on the other. The page is told before it
/// starts that the app has a bar, and one that never was keeps its own. The bar shows only for a page
/// that sent a `Tabs`, which one from before this never does. A page from before tasks says nothing about
/// them, and has no tab for them either.
struct Tabs: Equatable, Sendable {
    enum Tab: String, CaseIterable, Sendable { case home, tasks, search, settings }

    /// None for one this app doesn't know, which leaves the others to tap.
    var current: Tab?
    /// Marked on the feed, which is `home`. The page leaves it at none while you are there.
    var waiting: Int
    /// Tasks from agents you haven't seen, marked the same way. None from a page that has no tasks.
    var tasks: Int?
    var isShown: Bool

    init(_ message: [String: Any]) {
        current = (message["current"] as? String).flatMap(Tab.init)
        waiting = message["waiting"] as? Int ?? 0
        tasks = message["tasks"] as? Int
        isShown = message["shown"] as? Bool ?? false
    }

    /// The ones to show, in their order.
    var all: [Tab] { Tab.allCases.filter { $0 != .tasks || tasks != nil } }

    /// Runs before anything of the page does. A page that has tasks looks for both, and draws its own bar in
    /// an app from before them. Board's first name stays in it, for a page or an app from before the new one.
    static let announce = "window.bodoTabs = true; window.bodoTasks = true"

    static func tapped(_ tab: Tab) -> String {
        "window.dispatchEvent(new CustomEvent('bodo:tab', { detail: '\(tab.rawValue)' }))"
    }
}
