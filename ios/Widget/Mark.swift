import SwiftUI

/// The app's own mark, the same drawing as in src/shared/mark.ts: two dots next to each other, the
/// second one a light. The light also differs in shape, since a widget can be all in one color.
struct Mark: View {
    enum Light {
        case connected
        /// Open in the middle.
        case needsYou
        /// Smaller.
        case noConnection
    }

    /// Whether the light turns amber while something needs an answer, as `SHOWS_NEEDS_YOU` says in
    /// src/shared/mark.ts for the page. Change both together.
    static let showsNeedsYou = true

    var light: Light
    /// Of the square it is drawn in, 32 units wide. It only takes up the room of the dots.
    var size: CGFloat = 18

    @Environment(\.accessibilityReduceMotion) private var reducesMotion

    var body: some View {
        let unit = size / 32
        HStack(spacing: 4 * unit) {
            Disc(radius: 6 * unit).fill(.primary).frame(width: 12 * unit)
            Disc(radius: (light == .noConnection ? 4 : 6.125) * unit, hole: light == .needsYou ? 3 * unit : 0)
                .fill(color, style: FillStyle(eoFill: true)).widgetAccentable()
                .frame(width: 12.25 * unit)
        }
        .frame(height: 12.25 * unit)
        .animation(reducesMotion ? nil : .smooth(duration: 0.25), value: light)
        // The words next to it say the other two
        .accessibilityElement()
        .accessibilityLabel("No connection")
        .accessibilityHidden(light != .noConnection)
    }

    private var color: AnyShapeStyle {
        switch light {
        case .connected: AnyShapeStyle(Color.connected)
        case .needsYou: AnyShapeStyle(Color.needsYou)
        case .noConnection: AnyShapeStyle(.secondary)
        }
    }

    /// In the middle of its frame.
    private struct Disc: Shape {
        var radius: CGFloat
        var hole: CGFloat = 0

        var animatableData: AnimatablePair<CGFloat, CGFloat> {
            get { .init(radius, hole) }
            set { (radius, hole) = (newValue.first, newValue.second) }
        }

        func path(in rect: CGRect) -> Path {
            var path = Path()
            for r in [radius, hole] where r > 0 { path.addEllipse(in: CGRect(x: rect.midX - r, y: rect.midY - r, width: 2 * r, height: 2 * r)) }
            return path
        }
    }
}

extension Face {
    /// The same as in the app. No connection comes first: what waits may have been answered since.
    var light: Mark.Light {
        isLate ? .noConnection : Mark.showsNeedsYou && number > 0 ? .needsYou : .connected
    }
}

extension Color {
    static let connected = Color(light: 0x16A34A, dark: 0x3DBE6C)
    static let needsYou = Color(light: 0xCC8000, dark: 0xF0B13F)
    /// A card on the board.
    static let board = Color(light: 0xFFFFFF, dark: 0x181818)

    private init(light: Int, dark: Int) {
        self.init(uiColor: UIColor {
            let hex = $0.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(hex >> 16) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1)
        })
    }
}
