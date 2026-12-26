import SwiftUI

/// The app's own mark, as in src/web/favicon.svg. Its dots are lit while something needs you.
struct Mark: View {
    var isLit: Bool
    var size: CGFloat = 18

    var body: some View {
        ZStack {
            Strokes().stroke(style: StrokeStyle(lineWidth: 3.6 / 32 * size, lineCap: .round))
            Dots().fill(isLit ? AnyShapeStyle(Color.lit) : AnyShapeStyle(.secondary)).widgetAccentable()
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private struct Strokes: Shape {
        func path(in rect: CGRect) -> Path {
            var path = Path()
            for (from, to) in [((5, 12), (25, 12)), ((15, 4), (15, 29)), ((9, 18.5), (5.5, 24.5)), ((21, 18.5), (24.5, 24.5))] as [((CGFloat, CGFloat), (CGFloat, CGFloat))] {
                path.move(to: CGPoint(x: from.0, y: from.1))
                path.addLine(to: CGPoint(x: to.0, y: to.1))
            }
            return path.applying(CGAffineTransform(scaleX: rect.width / 32, y: rect.height / 32))
        }
    }

    private struct Dots: Shape {
        func path(in rect: CGRect) -> Path {
            var path = Path()
            for x in [22.2, 27.9] { path.addEllipse(in: CGRect(x: x - 2.3, y: 5 - 2.3, width: 4.6, height: 4.6)) }
            return path.applying(CGAffineTransform(scaleX: rect.width / 32, y: rect.height / 32))
        }
    }
}

extension Color {
    static let lit = Color(light: 0x16A34A, dark: 0x3DBE6C)
    /// A card on the board.
    static let board = Color(light: 0xFFFFFF, dark: 0x181818)

    private init(light: Int, dark: Int) {
        self.init(uiColor: UIColor {
            let hex = $0.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(hex >> 16) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1)
        })
    }
}
