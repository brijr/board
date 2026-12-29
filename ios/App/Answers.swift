import UIKit
import WidgetKit

/// Sends what you answer from a notification or the widget, without the app open.
@MainActor
final class Answers {
    let queue: AnswerQueue
    /// What iOS sends for us, by a name of its own.
    static let session = "\(Bundle.main.bundleIdentifier!).answers"
    private(set) lazy var later = Later(id: Self.session) { [weak self] in await self?.sentLater($0, $1) }

    /// Board often answers within a second, so a hiccup isn't worth a word.
    private static let tellAfter: Duration = .seconds(4)
    /// Until then a tap on the widget changes nothing there, and after that it says "Sending…".
    private static let showsSending: Duration = .seconds(1.5)
    /// iOS stops the app about half a minute after a tap on a notification, and one try can take 12 seconds.
    private static let lastTry: Duration = .seconds(10)
    private static let folder = URL.applicationSupportDirectory.appending(path: "answers")

    /// Questions that were answered on the widget, until it has been told how that went.
    private var onWidget: Set<String> = []
    /// What was answered there, and not turned down.
    private var given: [Target] = []
    /// iOS draws the widget again once these taps are over.
    private var taps: [String: CheckedContinuation<Void, Never>] = [:]

    init() {
        // Where they were before there was a widget
        try? FileManager.default.moveItem(at: Self.folder.appending(path: "waiting.json"), to: Kept.answers.file)
        queue = AnswerQueue(
            file: Kept.answers.file,
            send: { answer in
                guard let board = answer.board else { return .unreachable }
                return await Board(url: board).send(answer)
            },
            wasSent: { answer in
                guard let board = answer.board else { return nil }
                return await Board(url: board).wasSent(answer.key)
            }
        )
        // Picks up what was sent while the app wasn't running
        _ = later
        AnswerIntent.give = { [weak self] in await self?.tapped($0) }
    }

    /// Takes a tap on the widget, and comes back once there is something to say about it.
    private func tapped(_ answer: Answer) async {
        // It may be tapped again before the widget has changed
        guard let tag = answer.tag, !given.contains(answer.to) else { return }
        // The widget still showed another board
        guard answer.isHere else { return await give(answer) }
        onWidget.insert(tag)
        given.append(answer.to)
        Task {
            await give(answer)
            // The page has taken it over
            onWidget.remove(tag)
            endTap(tag)
        }
        await withCheckedContinuation {
            taps[tag] = $0
            Task {
                try? await Task.sleep(for: Self.showsSending)
                endTap(tag)
            }
        }
    }

    @discardableResult
    private func endTap(_ tag: String) -> Bool {
        guard let tap = taps.removeValue(forKey: tag) else { return false }
        tap.resume()
        return true
    }

    /// False when it wasn't answered on the widget, or the widget has had its say.
    private func tellWidget(_ answer: Answer, _ outcome: Waiting.Last.Outcome) -> Bool {
        guard let tag = answer.tag, onWidget.remove(tag) != nil else { return false }
        Waiting.change { $0.last = .init(text: answer.text, outcome: outcome) }
        if !endTap(tag) { WidgetCenter.shared.reloadAllTimelines() }
        return true
    }

    /// Takes an answer, and stays awake until Board has it or it has to wait.
    func give(_ answer: Answer) async {
        let tapped = answer.tag.map(onWidget.contains) ?? false
        await queue.add(answer)
        if answer.isHere {
            await Alerts.mark(answer.tag, answered: true, last: tapped ? .init(text: answer.text, outcome: .sending) : nil)
        }
        let task = UIApplication.shared.beginBackgroundTask()
        defer { UIApplication.shared.endBackgroundTask(task) }

        let notice = Task {
            try await Task.sleep(for: Self.tellAfter)
            await sayWaits(answer)
        }
        let start = ContinuousClock.now
        for pause in [0, 1, 2, 3, 4] where ContinuousClock.now - start < Self.lastTry {
            try? await Task.sleep(for: .seconds(pause))
            // It is done, or the page has taken it over
            guard await waits(answer) else { return notice.cancel() }
            if await finish(answer, await queue.deliver(answer.key)) { return notice.cancel() }
        }
        _ = await notice.result
        await sendLater(answer)
    }

    private func waits(_ answer: Answer) async -> Bool {
        await queue.waiting.contains { $0.key == answer.key }
    }

    /// Tries all that wait, but for those of the board that it is `leaving` alone.
    func flush(leaving: URL? = nil) async {
        for (answer, heard) in await queue.flush(leaving: leaving) { await finish(answer, heard) }
    }

    /// The page has these now, and sends them itself.
    func handedOver(_ keys: Set<String>) async {
        await queue.remove(keys)
        for key in keys { await clear(key) }
        if !keys.isEmpty { WidgetCenter.shared.reloadAllTimelines() }
    }

    /// What is on its way still goes to the board it was for. The widget now has another to show.
    func boardChanged() {
        onWidget = []
        given = []
        Task { await flush() }
    }

    // MARK: What became of it

    /// Whether it is over, one way or the other.
    @discardableResult
    private func finish(_ answer: Answer, _ heard: Heard) async -> Bool {
        switch heard {
        case .unreachable:
            return false
        case .sent:
            _ = tellWidget(answer, .sent)
            await clear(answer.key)
            await Alerts.refresh()
        case .refused(let why):
            given.removeAll { $0 == answer.to }
            let told = tellWidget(answer, .refused(why))
            await clear(answer.key)
            // It may have closed, and then it must not come back
            await Alerts.refresh()
            if answer.isHere { await Alerts.mark(answer.tag, answered: false) }
            if !told {
                await Say.this("Not sent", "You answered “\(answer.text)”. \(why)", id: answer.key, item: answer.isHere ? answer.id : nil, hasToBeRead: true)
            }
        }
        // The widget said that it was waiting
        if answer.age > Self.tellAfter { WidgetCenter.shared.reloadAllTimelines() }
        return true
    }

    private func clear(_ key: String) async {
        Say.takeBack(key)
        try? FileManager.default.removeItem(at: Self.body(key))
        await later.cancel(key)
    }

    private func sayWaits(_ answer: Answer) async {
        guard await waits(answer) else { return }
        if tellWidget(answer, .waits) { return }
        WidgetCenter.shared.reloadAllTimelines()
        await Say.this(
            "Not sent yet", "“\(answer.text)” goes out by itself once Board can be reached. Open Board to send it sooner.",
            id: answer.key, item: answer.isHere ? answer.id : nil)
    }

    // MARK: With the app closed

    private static func body(_ key: String) -> URL { folder.appending(path: "\(key).json") }

    /// Leaves it to iOS. `after` a try that failed it waits a little longer each time.
    private func sendLater(_ answer: Answer, after wait: TimeInterval = 0) async {
        guard let board = answer.board, let request = try? Board(url: board).posting(answer) else { return }
        let file = Self.body(answer.key)
        do {
            try FileManager.default.createDirectory(at: Self.folder, withIntermediateDirectories: true)
            try request.httpBody?.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch { return }
        await later.send(request, file: file, key: answer.key, after: wait)
    }

    private func sentLater(_ key: String, _ heard: Heard) async {
        guard let answer = await queue.waiting.first(where: { $0.key == key }) else { return }
        if heard != .unreachable {
            await queue.remove([key])
            await finish(answer, heard)
        } else {
            // Too old to go out: this only asks whether it had arrived
            if answer.age > .seconds(AnswerQueue.keep), await finish(answer, await queue.deliver(key)) { return }
            await sendLater(answer, after: Later.pause(answer.age))
        }
    }
}
