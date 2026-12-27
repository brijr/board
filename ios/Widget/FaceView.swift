import AppIntents
import SwiftUI
import WidgetKit

struct FaceView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.widgetContentMargins) private var margins
    var face: Face
    var isSetUp = true
    var showsQuestion = true

    var body: some View {
        switch family {
        case .accessoryInline, .accessoryCircular, .accessoryRectangular:
            LockScreenView(face: face, showsQuestion: showsQuestion).widgetURL(face.asking.first?.link)
        default:
            HomeScreenView(family: family, margins: margins, face: face, isSetUp: isSetUp)
        }
    }
}

struct HomeScreenView: View {
    var family: WidgetFamily
    /// What iOS keeps free around this.
    var margins: EdgeInsets
    var face: Face
    var isSetUp = true

    var body: some View {
        home.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    /// Buttons may come closer to the edge than words, which gives them more room.
    private var buttonsOut: EdgeInsets {
        let out = { min(0, Inset.buttons - $0) }
        return EdgeInsets(top: out(margins.top), leading: out(margins.leading), bottom: out(margins.bottom), trailing: out(margins.trailing))
    }

    @ViewBuilder private var home: some View {
        if let told = face.told {
            Told(last: told, light: face.light)
        } else if let first = face.asking.first {
            switch family {
            case .systemSmall: Small(message: first, face: face).widgetURL(first.link)
            case .systemLarge: Large(face: face).padding(buttonsOut)
            default: Medium(message: first, face: face).padding(buttonsOut)
            }
        } else {
            VStack(alignment: .leading, spacing: 4) {
                Mark(light: face.light)
                Spacer(minLength: 0)
                Text(isSetUp ? (face.number > 0 ? face.count : "Nothing needs you.") : "Open Board to connect it.")
                    .font(.subheadline)
                    .foregroundStyle(face.number > 0 ? .primary : .secondary)
                Note(text: face.note)
            }
        }
    }
}

extension Face {
    var count: String { number == 1 ? "1 question waits" : "\(number) questions wait" }

    /// How many wait besides those that show.
    func more(than shown: Int) -> String? { number > shown ? "\(number - shown) more" : nil }
}

// MARK: Home Screen

private struct Small: View {
    var message: Message
    var face: Face

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Mark(light: face.light)
                Spacer()
                Text("\(face.number)").font(.headline).monospacedDigit().contentTransition(.numericText())
                    .accessibilityLabel(face.count)
            }
            Question(message: message).font(.subheadline.weight(.medium)).frame(maxHeight: .infinity, alignment: .topLeading)
            if face.note == nil { Asker(message: message) } else { Note(text: face.note) }
        }
    }
}

private struct Medium: View {
    var message: Message
    var face: Face

    var body: some View {
        ViewThatFits(in: .vertical) {
            ForEach(message.choices == nil ? [] : Way.all([.rows]), id: \.self) { way in
                ask(way.room) { AnswerRows(message: message, look: way.look) }
            }
            ask(.any) { OpenButton(message: message) }
        }
    }

    private func ask(_ room: Way.Room, @ViewBuilder answers: () -> some View) -> some View {
        Ask(message: message, light: face.light, more: face.more(than: 1), note: face.note, room: room, style: .subheadline, small: .footnote, answers: answers)
    }
}

/// Two questions when both can be answered, else the first with its answers under each other.
private struct Large: View {
    var face: Face

    var body: some View {
        ViewThatFits(in: .vertical) {
            ForEach(ways, id: \.self) { way in
                switch way.form {
                case .two:
                    VStack(alignment: .leading, spacing: 12) {
                        half(face.asking[0], more: face.more(than: 2), note: face.note, way)
                        Divider().padding(.horizontal, Inset.words)
                        half(face.asking[1], way)
                    }
                case .column: one(way.room) { AnswerColumn(message: first, look: way.look) }
                case .rows: one(way.room) { AnswerRows(message: first, look: way.look) }
                }
            }
            one(.any) { OpenButton(message: first) }
        }
    }

    private var first: Message { face.asking[0] }

    private var ways: [Way] {
        Way.all((face.asking.count > 1 ? [.two] : []) + (first.choices == nil ? [] : [.column, .rows]))
    }

    private func half(_ message: Message, more: String? = nil, note: String? = nil, _ way: Way) -> some View {
        Ask(message: message, light: face.light, more: more, note: note, room: way.room, style: .callout, small: .footnote) {
            if message.choices == nil { OpenButton(message: message) } else { AnswerRows(message: message, look: way.look) }
        }
    }

    private func one(_ room: Way.Room, @ViewBuilder answers: () -> some View) -> some View {
        Ask(message: first, light: face.light, more: face.more(than: 1), note: face.note, room: room, style: .title3, small: .subheadline, answers: answers)
    }
}

/// One way to show a question with its answers.
private struct Way: Hashable {
    enum Form { case rows, column, two }

    /// How much shows above the answers. The question gives up its room before they do, since a tap on
    /// it opens the card.
    enum Room {
        /// Who asks, and all of the question.
        case whole
        /// The same in smaller words.
        case small
        /// Who asks, and two lines of it or more.
        case start
        /// Two lines without who asks.
        case bare
        /// One line without who asks.
        case line
        /// As much as there is room for above a single button.
        case any
    }

    var form: Form
    var room: Room
    var look: AnswerLook

    /// The best first. Smaller words beat no answers, so with larger text the answers end up no larger
    /// than usual. Two questions would leave each too little room then.
    static func all(_ forms: [Form]) -> [Way] {
        [DynamicTypeSize.accessibility5, .large].flatMap { largest in
            forms.filter { $0 != .two || largest != .large }.flatMap { form in
                [Room.whole, .small, .start, .bare, .line].filter { form != .two || $0 != .line }.flatMap { room in
                    [Font.TextStyle.subheadline, .footnote].map { Way(form: form, room: room, look: AnswerLook(style: $0, largest: largest)) }
                }
            }
        }
    }
}

private enum Inset {
    /// How far buttons are from the edge of the widget.
    static let buttons: CGFloat = 12
    /// How much further in words are than buttons.
    static let words: CGFloat = 4
}

private struct Ask<Answers: View>: View {
    var message: Message
    var light: Mark.Light
    var more: String?
    var note: String?
    var room: Way.Room
    var style: Font.TextStyle
    var small: Font.TextStyle
    @ViewBuilder var answers: Answers

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            CardLink(message: message) { words.contentShape(.rect) }.padding(.horizontal, Inset.words)
            answers
        }
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 4) {
            switch room {
            case .whole, .small, .any:
                Header(text: message.title, light: light, more: more)
                question(atLeast: room == .any ? 1 : nil)
                Note(text: note)
            case .start:
                if note == nil { Header(text: message.title, light: light, more: more) } else { Header(text: note, cut: .middle, light: light, more: more) }
                question(atLeast: 2)
            case .bare where note != nil, .line where note != nil:
                Header(text: note, cut: .middle, light: light, more: more)
                question(atLeast: 1)
            case .bare, .line:
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Mark(light: light, size: 16).alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
                    question(atLeast: room == .bare ? 2 : 1)
                    More(text: more)
                }
            }
        }
    }

    /// Takes all the room there is, but needs only that many lines.
    private func question(atLeast lines: Int?) -> some View {
        let text = Question(message: message).font(.system(room == .small ? small : style).weight(.medium))
        return text.lineLimit(lines).fixedSize(horizontal: false, vertical: true).hidden()
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .overlay(alignment: .topLeading) { text }
    }
}

private struct Header: View {
    var text: String?
    var cut = Text.TruncationMode.tail
    var light: Mark.Light
    var more: String?

    var body: some View {
        HStack(spacing: 6) {
            Mark(light: light, size: 16)
            Text(text ?? "").font(.footnote).foregroundStyle(.secondary).lineLimit(1).truncationMode(cut).privacySensitive()
            Spacer(minLength: 8)
            More(text: more)
        }
    }
}

private struct More: View {
    var text: String?

    var body: some View {
        if let text { Text(text).font(.footnote).foregroundStyle(.secondary).lineLimit(1).fixedSize() }
    }
}

private struct Asker: View {
    var message: Message

    var body: some View {
        Text(message.title ?? "").font(.footnote).foregroundStyle(.secondary).lineLimit(1).privacySensitive()
    }
}

private struct Question: View {
    var message: Message

    var body: some View {
        Text(message.question).multilineTextAlignment(.leading).privacySensitive()
    }
}

private struct Note: View {
    var text: String?

    var body: some View {
        if let text { Text(text).font(.caption).foregroundStyle(.secondary).lineLimit(2).privacySensitive() }
    }
}

struct CardLink<Label: View>: View {
    var message: Message
    @ViewBuilder var label: Label

    var body: some View {
        if let link = message.link { Link(destination: link) { label } } else { label }
    }
}

/// What became of a tap.
private struct Told: View {
    var last: Waiting.Last
    var light: Mark.Light

    var body: some View {
        switch last.outcome {
        // Else a second tap would open the app
        case .sending, .sent: Button(intent: AnswerIntent()) { face }.buttonStyle(.plain)
        case .waits, .refused: face
        }
    }

    private var face: some View {
        VStack(alignment: .leading, spacing: 2) {
            Mark(light: light)
            Spacer(minLength: 4)
            Text(title).font(.headline)
            Text(words).font(.subheadline).foregroundStyle(.secondary).privacySensitive().minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .contentShape(.rect)
    }

    private var title: String {
        switch last.outcome {
        case .sending: "Sending…"
        case .sent: "Sent"
        case .waits: "Not sent yet"
        case .refused: "Not sent"
        }
    }

    private var words: String {
        switch last.outcome {
        case .sending, .sent: "“\(last.text)”"
        case .waits: "“\(last.text)” goes out by itself once Board can be reached."
        case .refused(let why): "You answered “\(last.text)”. \(why)"
        }
    }
}

// MARK: Lock Screen

private struct LockScreenView: View {
    @Environment(\.widgetFamily) private var family
    var face: Face
    var showsQuestion: Bool

    private var question: Message? { showsQuestion ? face.asking.first : nil }

    var body: some View {
        switch family {
        case .accessoryInline:
            if let question { Text("\(face.number) wait: \(question.question)").privacySensitive() } else { Text(count) }
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                VStack(spacing: 0) {
                    Mark(light: face.light, size: face.number > 0 ? 20 : 32)
                    if face.number > 0 { Text("\(face.number)").font(.title3.weight(.semibold)).monospacedDigit() }
                }
            }
            .accessibilityElement()
            .accessibilityLabel(face.isLate ? "\(count) No connection." : count)
        default:
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 4) {
                    Mark(light: face.light, size: 16)
                    Text(count).font(.headline).lineLimit(1).minimumScaleFactor(0.8).widgetAccentable()
                }
                if let question { Question(message: question).font(.footnote).lineLimit(2) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var count: String { face.number > 0 ? face.count : "Nothing needs you." }
}
