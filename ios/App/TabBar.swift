import UIKit

/// The system's own tab bar, over the page. It does what the page says.
final class TabBar: UITabBar, UITabBarDelegate {
    private let tapped: (Tabs.Tab) -> Void
    private let tabs: [(tab: Tabs.Tab, item: UITabBarItem)]
    private var isShown = false
    private var isWanted = false
    private var isTyping = false

    init(tapped: @escaping (Tabs.Tab) -> Void) {
        self.tapped = tapped
        tabs = Tabs.Tab.allCases.map { tab in
            let (title, image, selected) =
                switch tab {
                case .home: ("Home", "house", "house.fill")
                case .search: ("Search", "magnifyingglass", "magnifyingglass")
                case .settings: ("Settings", "gearshape", "gearshape.fill")
                }
            let item = UITabBarItem(title: title, image: UIImage(systemName: image), selectedImage: UIImage(systemName: selected))
            // A dot, as on the page. A badge with nothing in it is as big as one with a number
            item.badgeColor = .clear
            item.setBadgeTextAttributes([.foregroundColor: UIColor(resource: .warning), .font: UIFont.systemFont(ofSize: 11)], for: .normal)
            return (tab, item)
        }
        super.init(frame: .zero)
        items = tabs.map(\.item)
        // Where a page starts, so it isn't seen being picked
        selectedItem = items?.first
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
            selectedItem = tabs.first { $0.tab == new.current }?.item
            let home = tabs[0].item
            home.badgeValue = new.waiting > 0 ? "●" : nil
            home.accessibilityValue = new.waiting > 0 ? "\(new.waiting) waiting on you" : nil
        }
        isWanted = new?.isShown == true
        move(animated: animated)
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
        guard let tab = tabs.first(where: { $0.item == item })?.tab else { return }
        tapped(tab)
    }
}
