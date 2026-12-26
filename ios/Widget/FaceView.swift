import AppIntents
import SwiftUI
import WidgetKit

struct FaceView: View {
    @Environment(\.widgetFamily) private var family
    var face: Face
    var isSetUp = true
    var showsQuestion = true

    var body: some View {
        switch family {
        case .accessoryInline, .accessoryCircular, .accessoryRectangular:
            LockScreenView(face: face, showsQuestion: showsQuestion).widgetURL(face.asking.first?.link)
        default:
            home.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    @ViewBuilder private var home: some View {
        if let told = face.told {
            Told(last: told)
        } else if let first = face.asking.first {
            switch family {
            case .systemSmall: Small(message: first, face: face).widgetURL(first.link)
            case .systemLarge: Large(face: face)
            default: Block(message: first, face: face)
            }
        } else {
            VStack(alignment: .leading, spacing: 4) {
                Mark(isLit: isSetUp && face.number > 0)
                Spacer(minLength: 0)
                Text(isSetUp ? (face.number > 0 ? face.count : "Nothing needs you.") : "Open Bodo to connect it.")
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
                Mark(isLit: true)
                Spacer()
                Text("\(face.number)").font(.headline).monospacedDigit().contentTransition(.numericText())
                    .accessibilityLabel(face.count)
            }
            Question(message: message).font(.subheadline.weight(.medium)).frame(maxHeight: .infinity, alignment: .topLeading)
            if face.note == nil { Asker(message: message) } else { Note(text: face.note) }
        }
    }
}

/// One question with its answers, as the medium widget shows it.
private struct Block: View {
    var message: Message
    var face: Face

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Header(message: message, more: face.more(than: 1))
            CardLink(message: message) {
                Question(message: message).font(.subheadline.weight(.medium))
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
            Note(text: face.note)
            AnswerRow(message: message)
        }
    }
}

private struct Large: View {
    var face: Face

    var body: some View {
        if face.asking.count > 1 {
            ViewThatFits(in: .vertical) {
                two(face.asking[0], face.asking[1])
                one(face.asking[0])
            }
        } else {
            one(face.asking[0])
        }
    }

    private func two(_ first: Message, _ second: Message) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            half(first, more: face.more(than: 2))
            Divider()
            half(second)
            if face.note != nil { Note(text: face.note) }
        }
    }

    private func half(_ message: Message, more: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Header(message: message, more: more)
            CardLink(message: message) {
                Question(message: message).font(.callout.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
            AnswerRow(message: message)
        }
    }

    private func one(_ message: Message) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Header(message: message, more: face.more(than: 1))
            CardLink(message: message) {
                Question(message: message).font(.title3.weight(.medium)).minimumScaleFactor(0.75)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
            .layoutPriority(-1)
            Note(text: face.note)
            AnswerColumn(message: message)
        }
    }
}

// MARK: Parts

private struct Header: View {
    var message: Message
    var more: String?

    var body: some View {
        HStack(spacing: 6) {
            Mark(isLit: true, size: 16)
            Asker(message: message)
            Spacer(minLength: 8)
            if let more { Text(more).font(.footnote).foregroundStyle(.secondary).lineLimit(1).fixedSize() }
        }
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

private struct CardLink<Label: View>: View {
    var message: Message
    @ViewBuilder var label: Label

    var body: some View {
        if let link = message.link { Link(destination: link) { label } } else { label }
    }
}

/// The answers next to each other, or a way to the card when they can't be read like that.
private struct AnswerRow: View {
    var message: Message

    var body: some View {
        ViewThatFits(in: .vertical) {
            if let choices = message.choices {
                row(choices)
                // Smaller words beat no answers
                row(choices).dynamicTypeSize(...DynamicTypeSize.large)
            }
            OpenButton(message: message)
        }
        .frame(height: AnswerLabel.height)
    }

    private func row(_ choices: [String]) -> some View {
        HStack(spacing: 8) { ForEach(choices, id: \.self) { AnswerButton(choice: $0, message: message) } }
    }
}

private struct AnswerColumn: View {
    var message: Message

    var body: some View {
        ViewThatFits(in: .vertical) {
            if let choices = message.choices {
                VStack(spacing: 8) { ForEach(choices, id: \.self) { AnswerButton(choice: $0, message: message) } }
            }
            AnswerRow(message: message)
        }
    }
}

private struct AnswerButton: View {
    var choice: String
    var message: Message

    var body: some View {
        Button(intent: AnswerIntent(choice, to: message)) { AnswerLabel(text: choice) }.buttonStyle(.plain)
    }
}

/// For a question that takes several answers, or words, or an approval that only T3 can take.
private struct OpenButton: View {
    var message: Message

    var body: some View {
        CardLink(message: message) { AnswerLabel(text: message.answers == nil ? "Open in Bodo" : "Answer in Bodo") }
    }
}

private struct AnswerLabel: View {
    static let height: CGFloat = 44
    var text: String

    var body: some View {
        Text(text)
            .font(.subheadline.weight(.medium))
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .privacySensitive()
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity, minHeight: Self.height)
            .background(.fill.tertiary, in: .rect(cornerRadius: 14, style: .continuous))
    }
}

extension Message {
    /// Nil when it is only answered on its card.
    fileprivate var choices: [String]? {
        guard let choices = answers?.choices, !choices.isEmpty else { return nil }
        return choices
    }
}

/// What became of a tap.
private struct Told: View {
    var last: Waiting.Last

    var body: some View {
        switch last.outcome {
        // Else a second tap would open the app
        case .sending, .sent: Button(intent: AnswerIntent()) { face }.buttonStyle(.plain)
        case .waits, .refused: face
        }
    }

    private var face: some View {
        VStack(alignment: .leading, spacing: 2) {
            Mark(isLit: false)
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
        case .waits: "“\(last.text)” goes out by itself once Bodo can be reached."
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
                    Mark(isLit: face.number > 0, size: face.number > 0 ? 16 : 24)
                    if face.number > 0 { Text("\(face.number)").font(.title3.weight(.semibold)).monospacedDigit() }
                }
            }
            .accessibilityElement()
            .accessibilityLabel(count)
        default:
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 4) {
                    Mark(isLit: face.number > 0, size: 14)
                    Text(count).font(.headline).lineLimit(1).minimumScaleFactor(0.8).widgetAccentable()
                }
                if let question { Question(message: question).font(.footnote).lineLimit(2) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var count: String { face.number > 0 ? face.count : "Nothing needs you." }
}

// MARK: Previews

#Preview(as: .systemMedium) { QuestionWidget() } timeline: { Moment(date: .now, face: .example) }
#Preview(as: .systemLarge) { QuestionWidget() } timeline: { Moment(date: .now, face: .example) }
