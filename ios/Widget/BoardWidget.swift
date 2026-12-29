import SwiftUI
import WidgetKit

@main
struct BoardWidgets: WidgetBundle {
    var body: some Widget { QuestionWidget() }
}

struct QuestionWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "questions", provider: Questions()) { moment in
            FaceView(face: moment.face, isSetUp: moment.isSetUp, showsQuestion: moment.showsQuestion)
                .containerBackground(Color.board, for: .widget)
        }
        .configurationDisplayName("Needs you")
        .description("Shows the question that has waited longest. The larger ones let you answer it.")
        .supportedFamilies([
            .systemMedium, .systemLarge, .systemSmall, .accessoryRectangular, .accessoryCircular, .accessoryInline,
        ])
    }
}

struct Moment: TimelineEntry {
    var date: Date
    var face: Face
    var isSetUp = true
    var showsQuestion = Store.showsQuestion
}

/// Asks Board what waits, and falls back on what the phone knows already.
struct Questions: TimelineProvider {
    /// iOS redraws a widget 40 to 70 times a day of its own accord. Notifications say when something
    /// changes, so with those on this only has to catch what they missed.
    private var next: TimeInterval { Store.defaults.bool(forKey: "alerts") ? 3600 : 1800 }

    func placeholder(in context: Context) -> Moment { Moment(date: .now, face: .example) }

    func getSnapshot(in context: Context, completion: @escaping @Sendable (Moment) -> Void) {
        let waiting = Waiting.saved
        let isSetUp = context.isPreview || Store.board != nil
        let face = context.isPreview && waiting.asking.isEmpty ? .example : Face(waiting, isLate: !isSetUp)
        completion(Moment(date: .now, face: face, isSetUp: isSetUp))
    }

    func getTimeline(in context: Context, completion: @escaping @Sendable (Timeline<Moment>) -> Void) {
        guard Store.board != nil else {
            return completion(Timeline(entries: [Moment(date: .now, face: Face(Waiting(), isLate: true), isSetUp: false)], policy: .never))
        }
        Task {
            // Right after a tap there is something to say at once, and the app asks Board itself
            let told = Waiting.saved.last.map { Date.now < $0.at + $0.outcome.stays } ?? false
            let reached = if told { true } else { await Waiting.refresh(redraw: false, patience: 8) }
            let now = Date.now
            let unsent = Kept.answers.all().filter(\.isHere).map(\.text)
            let entries = Face.timeline(.saved, unsent: unsent, reached: reached, now: now).map { Moment(date: $0.at, face: $0.face) }
            completion(Timeline(entries: entries, policy: .after(now + next)))
        }
    }
}

extension Face {
    static let example: Face = {
        var waiting = Waiting(count: 3)
        var message = Message(tag: "example", title: "shop: claude", body: "The faster checkout is ready and all checks pass. Send it out today, or wait for the new icons?")
        message.answers = .init(to: Target(kind: .post), choices: ["Send it out today", "Wait for the icons", "Show me first"], unlock: false)
        waiting.questions = [message]
        return Face(waiting)
    }()
}

// MARK: Previews

#Preview(as: .systemMedium) { QuestionWidget() } timeline: { Moment(date: .now, face: .example) }
#Preview(as: .systemLarge) { QuestionWidget() } timeline: { Moment(date: .now, face: .example) }
