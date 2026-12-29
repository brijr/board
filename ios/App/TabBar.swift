import UIKit

/// The system's own tab bar, over the page. It does what the page says.
final class TabBar: UITabBar, UITabBarDelegate {
    private let tapped: (Tabs.Tab) -> Void
    private let itemOf: [Tabs.Tab: UITabBarItem]
    private var tabs: [Tabs.Tab] = []
    private var isShown = false
    private var isWanted = false
    private var isTyping = false

    init(tapped: @escaping (Tabs.Tab) -> Void) {
        self.tapped = tapped
        itemOf = Dictionary(uniqueKeysWithValues: Tabs.Tab.allCases.map { tab in
            let (title, image, selected) =
                switch tab {
                case .home: ("Feed", "house", "house.fill")
                case .tasks: ("Tasks", "checkmark.circle", "checkmark.circle.fill")
                case .search: ("Search", "magnifyingglass", "magnifyingglass")
                case .settings: ("Settings", "gearshape", "gearshape.fill")
                }
            let item = UITabBarItem(title: title, image: UIImage(systemName: image), selectedImage: UIImage(systemName: selected))
            // A dot, as on the page. A badge with nothing in it is as big as one with a number
            item.badgeColor = .clear
            // Only a question has the color
            let color = tab == .home ? UIColor(resource: .warning) : .label
            item.setBadgeTextAttributes([.foregroundColor: color, .font: UIFont.systemFont(ofSize: 11)], for: .normal)
            return (tab, item)
        })
        super.init(frame: .zero)
        put(Tabs.Tab.allCases)
        // Where a page starts, so it isn't seen being picked
        selectedItem = itemOf[.home]
        tintColor = .label
        delegate = self
        isHidden = true
        for name in [UIResponder.keyboardWillShowNotification, UIResponder.keyboardWillHideNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(keyboardMoves), name: name, object: nil)
        }
    }

    required init?(coder: NSCoder) { nil }

    /// Nothing, until a page has said that it leaves the tabs to the app.
    func show(_ new: Tabs?, animated: Bool) {
        if let new {
            put(new.all)
            selectedItem = new.current.flatMap { itemOf[$0] }
            mark(.home, new.waiting, "waiting on you")
            mark(.tasks, new.tasks ?? 0, "new")
        }
        isWanted = new?.isShown == true
        move(animated: animated)
    }

    private func put(_ new: [Tabs.Tab]) {
        guard new != tabs else { return }
        tabs = new
        items = new.compactMap { itemOf[$0] }
    }

    private func mark(_ tab: Tabs.Tab, _ count: Int, _ what: String) {
        itemOf[tab]?.badgeValue = count > 0 ? "●" : nil
        itemOf[tab]?.accessibilityValue = count > 0 ? "\(count) \(what)" : nil
    }

    /// It would shine through the keyboard.
    @objc private func keyboardMoves(_ note: Notification) {
        isTyping = note.name == UIResponder.keyboardWillShowNotification
        move(animated: true)
    }

    /// Down and out of the way, or back. It can turn around halfway.
    private func move(animated: Bool) {
        let shown = isWanted && !isTyping
        guard shown != isShown else { return }
        isShown = shown
        isHidden = false
        isUserInteractionEnabled = shown
        accessibilityElementsHidden = !shown
        let still = UIAccessibility.isReduceMotionEnabled
        let change = { [self] in
            alpha = shown || !still ? 1 : 0
            // Further than it has to go, as it slows down at the end
            transform = shown || still ? .identity : CGAffineTransform(translationX: 0, y: bounds.height * 1.3)
        }
        let done = { [self] (_: Bool) in isHidden = !isShown }
        guard animated else {
            change()
            return done(true)
        }
        UIView.animate(
            springDuration: 0.3, bounce: 0, options: [.beginFromCurrentState, .allowUserInteraction],
            animations: change, completion: done)
    }

    func tabBar(_ tabBar: UITabBar, didSelect item: UITabBarItem) {
        guard let tab = tabs.first(where: { itemOf[$0] == item }) else { return }
        tapped(tab)
    }
}
