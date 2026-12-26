import SwiftUI
import Testing
import WidgetKit

/// Draws the widget itself, at the sizes it has on two iPhones, and sees which answers can be tapped.
@MainActor struct FittingTests {
    struct Phone: Sendable, CustomTestStringConvertible {
        var testDescription: String
        var medium: CGSize
        var large: CGSize
    }

    nonisolated static let phones = [
        Phone(testDescription: "iPhone 17", medium: CGSize(width: 349.67, height: 164.33), large: CGSize(width: 349.67, height: 365)),
        Phone(testDescription: "iPhone Air", medium: CGSize(width: 366.67, height: 172.67), large: CGSize(width: 366.67, height: 382)),
    ]

    private static let margins = EdgeInsets(top: 18, leading: 18, bottom: 18, trailing: 18)

    nonisolated static let usual = [
        ["Merge and deploy it", "Leave it open"],
        ["Yes, both now", "Replies now, the bar with the widget", "Not yet"],
        ["Send visitors to the new page", "Keep both until next February", "Take the old ones down today", "Show me the visits page first"],
        ["Send it out to everyone this afternoon", "Only to the ten testers, until Monday", "Hold it until the new icons are ready"],
        ["Only on phones", "Phones and tablets", "Everywhere", "Nowhere yet", "Ask me again on Monday"],
        ["Ship it 🚀", "Wait for the family 👩‍👩‍👧‍👦", "Show me 👀"],
        ["Veröffentlichung verschieben", "Trotzdem heute veröffentlichen"],
        ["公開する", "来週まで待ってから公開する", "見せてください"],
    ]

    nonisolated static let tooLong = [
        ["Veröffentlichungszeitpunkt verschieben", "Datenschutzerklärung aktualisieren", "Benachrichtigungseinstellungen prüfen"],
        [
            "Yes, and send the short summary to everyone who asked for it last week, then close the list",
            "No, leave everything exactly as it is until I have read the whole thing myself this evening",
            "Something else that is just as long as the other two, so that none of them has enough room",
        ],
    ]

    private static let long = "The new bar and easier replies are ready and checked on a phone. Should both go out now, or should the bar wait for the widget?"

    private func ask(_ choices: [String], _ question: String = long) -> Message {
        var message = Message(tag: choices.joined(), title: "shop: claude", body: question)
        message.answers = .init(to: Target(kind: .post), choices: choices, unlock: false)
        return message
    }

    private func offered(_ messages: Message..., on phone: Phone, _ family: WidgetFamily = .systemMedium, text: DynamicTypeSize = .large, note: String? = nil) -> [String] {
        var waiting = Waiting(count: 5)
        waiting.questions = messages
        let size = family == .systemLarge ? phone.large : phone.medium
        var offered: [String] = []
        draw(
            HomeScreenView(family: family, margins: Self.margins, face: Face(waiting, note: note))
                .overlayPreferenceValue(Offered.self) { now in
                    let _ = (offered = now)
                    Color.clear
                }
                .padding(Self.margins).frame(width: size.width, height: size.height).dynamicTypeSize(text))
        return offered
    }

    private func draw(_ view: some View) {
        let renderer = ImageRenderer(content: view.environment(\.displayScale, 3))
        renderer.scale = 3
        #expect(renderer.uiImage != nil)
    }

    @Test(arguments: phones, usual) func `answers as long as they usually are can all be tapped`(phone: Phone, choices: [String]) {
        #expect(offered(ask(choices), on: phone) == choices)
        #expect(offered(ask(choices), on: phone, .systemLarge) == choices)
        // Also when there is something to say about how old it is
        #expect(offered(ask(choices), on: phone, note: "Last heard from Board 3 hours ago.") == choices)
    }

    @Test(arguments: phones, tooLong) func `it opens Board rather than cut an answer, break a word or leave one out`(phone: Phone, choices: [String]) {
        #expect(offered(ask(choices), on: phone) == [])
        // Under each other they have the whole width
        #expect(offered(ask(choices), on: phone, .systemLarge) == choices)
    }

    @Test(arguments: phones, [DynamicTypeSize.xSmall, .xxLarge, .accessibility1, .accessibility5]) func `with other text sizes there are still all of them or none`(phone: Phone, text: DynamicTypeSize) {
        for choices in Self.usual + Self.tooLong {
            for family in [WidgetFamily.systemMedium, .systemLarge] {
                let offered = offered(ask(choices), on: phone, family, text: text)
                #expect(offered == choices || offered == [])
            }
        }
        #expect(offered(ask(Self.usual[0]), on: phone, text: text) == Self.usual[0])
    }

    @Test(arguments: phones) func `the large one shows two questions only with all the answers to both`(phone: Phone) {
        let (short, four, words) = (ask(Self.usual[0]), ask(Self.usual[2]), ask(Self.tooLong[0]))
        #expect(offered(short, four, on: phone, .systemLarge) == Self.usual[0] + Self.usual[2])
        #expect(offered(short, words, on: phone, .systemLarge) == Self.usual[0])
        // One that is only answered on its card has a button for that
        #expect(offered(ask([]), short, on: phone, .systemLarge) == Self.usual[0])
    }

    @Test(arguments: usual) func `no answer is cut off`(choices: [String]) {
        var isCut: [Bool] = []
        draw(
            AnswerRows(message: ask(choices), look: AnswerLook(style: .footnote, largest: .large))
                .overlayPreferenceValue(Text.LayoutKey.self) { texts in
                    let _ = (isCut = texts.map(\.layout.isTruncated))
                    Color.clear
                }
                .frame(width: 325))
        #expect(isCut.count >= choices.count)
        #expect(!isCut.contains(true))
    }

    @Test func `rows keep the order and are about equally long`() {
        #expect(RowLayout.splits(1) == [[0..<1]])
        #expect(RowLayout.splits(3) == [[0..<3], [0..<2, 2..<3], [0..<1, 1..<3]])
        #expect(RowLayout.splits(4).prefix(2) == [[0..<4], [0..<2, 2..<4]])
        #expect(RowLayout.splits(5)[1] == [0..<3, 3..<5])
    }

    @Test func `it knows where a line can break`() {
        #expect("Merge and deploy it".unbreakable == ["Merge", "and", "deploy", "it"])
        #expect("Veröffentlichungszeitpunkt".unbreakable == ["Veröffentlichungszeitpunkt"])
        #expect("Ship it 👩‍👩‍👧‍👦".unbreakable == ["Ship", "it", "👩‍👩‍👧‍👦"])
        #expect("待ってから".unbreakable.count > 1)
        #expect("".unbreakable == [])
    }
}
