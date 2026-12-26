import SwiftUI

/// The answers next to each other, in one row or two. They are never cut off, broken inside a word or
/// left out: when they don't fit whole this asks for more room than there is, so `ViewThatFits` goes on.
struct AnswerRows: View {
    var message: Message
    var look: AnswerLook

    var body: some View {
        RowLayout {
            ForEach(message.choices ?? [], id: \.self) { AnswerButton(choice: $0, message: message, look: look) }
        }
        .dynamicTypeSize(...look.largest)
    }
}

/// The answers under each other, for the large widget.
struct AnswerColumn: View {
    var message: Message
    var look: AnswerLook

    var body: some View {
        VStack(spacing: RowLayout.gap) {
            ForEach(message.choices ?? [], id: \.self) { AnswerButton(choice: $0, message: message, look: look) }
        }
        .fixedSize(horizontal: false, vertical: true)
        .dynamicTypeSize(...look.largest)
    }
}

/// How the words of an answer look.
struct AnswerLook: Hashable {
    var style: Font.TextStyle
    var largest: DynamicTypeSize
}

/// For a question that takes several answers, or words, or an approval that only T3 can take, and for
/// answers too long to show.
struct OpenButton: View {
    var message: Message

    var body: some View {
        CardLink(message: message) {
            Text(message.answers == nil ? "Open in Board" : "Answer in Board")
                .font(.subheadline.weight(.medium)).lineLimit(1).minimumScaleFactor(0.5).answerShape()
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

private struct AnswerButton: View {
    var choice: String
    var message: Message
    var look: AnswerLook

    var body: some View {
        Button(intent: AnswerIntent(choice, to: message)) {
            // A widget draws `.system(_:weight:)` without its weight
            Whole(text: choice).font(.system(look.style).weight(.medium)).privacySensitive().answerShape()
        }
        .buttonStyle(.plain)
        .preference(key: Offered.self, value: [choice])
    }
}

/// The answers that a tap can give right now.
struct Offered: PreferenceKey {
    static let defaultValue: [String] = []
    static func reduce(value: inout [String], nextValue: () -> [String]) { value += nextValue() }
}

extension View {
    fileprivate func answerShape() -> some View {
        multilineTextAlignment(.center)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .frame(maxWidth: .infinity, minHeight: RowLayout.least, maxHeight: .infinity)
            .background(.fill.tertiary, in: .rect(cornerRadius: 14, style: .continuous))
    }
}

extension Message {
    /// Nil when it is only answered on its card.
    var choices: [String]? {
        guard let choices = answers?.choices, !choices.isEmpty else { return nil }
        return choices
    }
}

// MARK: Whether they fit

extension CGFloat {
    /// More than any widget has.
    fileprivate static let tooMuch: CGFloat = 10_000
}

/// Buttons in one row, or else in two, in the order they came. Those in a row are equally wide and tall.
struct RowLayout: Layout {
    /// What a thumb needs.
    static let least: CGFloat = 44
    static let gap: CGFloat = 8

    /// The ways to split them, those with rows of about the same number first.
    static func splits(_ count: Int) -> [[Range<Int>]] {
        let cuts = (1..<max(count, 1)).sorted { (abs(2 * $0 - count), -$0) < (abs(2 * $1 - count), -$1) }
        return [[0..<count]] + cuts.map { [0..<$0, $0..<count] }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 0
        return CGSize(width: width, height: rows(subviews, width: width).height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for (row, height) in rows(subviews, width: bounds.width).rows {
            let width = Self.width(of: row, in: bounds.width)
            for (column, index) in row.enumerated() {
                let x = bounds.minX + CGFloat(column) * (width + Self.gap)
                subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: width, height: height))
            }
            y += height + Self.gap
        }
    }

    private static func width(of row: Range<Int>, in whole: CGFloat) -> CGFloat {
        (whole - gap * CGFloat(row.count - 1)) / CGFloat(max(row.count, 1))
    }

    private func rows(_ subviews: Subviews, width: CGFloat) -> (rows: [(Range<Int>, CGFloat)], height: CGFloat) {
        let ways = Self.splits(subviews.count).map { split in
            let rows = split.map { row in
                let size = ProposedViewSize(width: Self.width(of: row, in: width), height: nil)
                return (row, row.map { subviews[$0].sizeThatFits(size).height }.max() ?? 0)
            }
            return (rows: rows, height: rows.map(\.1).reduce(0, +) + Self.gap * CGFloat(rows.count - 1))
        }
        if ways[0].height < .tooMuch { return ways[0] }
        return ways.min { $0.height < $1.height } ?? ways[0]
    }
}

/// Words on at most three lines, none of them broken in two.
private struct Whole: View {
    var text: String

    var body: some View {
        let parts = text.unbreakable
        WholeLayout(parts: parts.count) {
            Text(text)
            // As wide as the longest word
            Text(parts.joined(separator: "\n")).fixedSize().hidden()
        }
    }
}

private struct WholeLayout: Layout {
    var parts: Int

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let size = subviews[0].sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        guard let width = proposal.width else { return size }
        let longest = subviews[1].sizeThatFits(.unspecified)
        let line = longest.height / CGFloat(max(parts, 1))
        return longest.width <= width && size.height < line * 3.5 ? size : CGSize(width: width, height: .tooMuch)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for view in subviews {
            view.place(at: CGPoint(x: bounds.midX, y: bounds.midY), anchor: .center, proposal: ProposedViewSize(width: bounds.width, height: nil))
        }
    }
}

extension String {
    /// The parts that a line break can't come between, which are mostly its words.
    var unbreakable: [String] {
        let text = self as CFString
        let whole = CFRange(location: 0, length: CFStringGetLength(text))
        let tokens = CFStringTokenizerCreate(nil, text, whole, kCFStringTokenizerUnitLineBreak, nil)
        var parts: [String] = []
        while !CFStringTokenizerAdvanceToNextToken(tokens).isEmpty {
            let range = CFStringTokenizerGetCurrentTokenRange(tokens)
            parts.append((self as NSString).substring(with: NSRange(location: range.location, length: range.length)).trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return parts.filter { !$0.isEmpty }
    }
}
