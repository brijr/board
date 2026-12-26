import Foundation

/// Leaves things to iOS, which sends them once there is a connection, also while Board isn't running.
/// iOS starts the app again to hear how that went.
@MainActor
final class Later: NSObject {
    /// Tells iOS that everything it sent has been dealt with.
    var whenDelivered: (() -> Void)?

    private let heard: @MainActor (_ key: String, Heard) async -> Void
    private let session: URLSession
    private var received: [Int: Data] = [:]
    private var settling: [Task<Void, Never>] = []

    /// One `id` is for one process at a time. An extension keeps what it sends in the `group`.
    init(id: String, group: String? = nil, heard: @escaping @MainActor (_ key: String, Heard) async -> Void) {
        self.heard = heard
        let config = URLSessionConfiguration.background(withIdentifier: id)
        config.timeoutIntervalForResource = AnswerQueue.keep
        config.sharedContainerIdentifier = group
        let ear = Ear()
        session = URLSession(configuration: config, delegate: ear, delegateQueue: .main)
        super.init()
        ear.later = self
    }

    /// Does nothing when one with this `key` is on its way already.
    func send(_ request: URLRequest, file: URL, key: String, after wait: TimeInterval = 0) async {
        guard await !session.allTasks.contains(where: { $0.taskDescription == key && $0.state == .running }) else { return }
        var plain = request
        plain.httpBody = nil
        let task = session.uploadTask(with: plain, fromFile: file)
        task.taskDescription = key
        if wait > 0 { task.earliestBeginDate = Date(timeIntervalSinceNow: wait) }
        task.resume()
    }

    /// Those whose `key` starts with this one, but not `other`.
    func cancel(_ key: String, except other: String? = nil) async {
        for task in await session.allTasks {
            guard let its = task.taskDescription, its.hasPrefix(key), its != other else { continue }
            task.cancel()
        }
    }

    func cancelAll() async {
        for task in await session.allTasks { task.cancel() }
    }

    /// Longer each time, for one that was tapped this long ago.
    static func pause(_ age: Duration) -> TimeInterval { min(max(age / .seconds(1) / 2, 30), 900) }

    /// What the session tells. It holds on to this, and not to the rest.
    private final class Ear: NSObject, URLSessionDataDelegate {
        @MainActor weak var later: Later?

        nonisolated override init() {}

        nonisolated func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            let id = dataTask.taskIdentifier
            MainActor.assumeIsolated { later?.received[id, default: Data()].append(data) }
        }

        nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
            let id = task.taskIdentifier
            let response = task.response
            let key = task.taskDescription
            let failed = error != nil
            let cancelled = (error as? URLError)?.code == .cancelled
            MainActor.assumeIsolated {
                guard let later else { return }
                let data = later.received.removeValue(forKey: id) ?? Data()
                guard let key, !cancelled else { return }
                let heard = response.flatMap { failed ? nil : Board.heard($0, data) } ?? .unreachable
                later.settling.append(Task { await later.heard(key, heard) })
            }
        }

        nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
            MainActor.assumeIsolated {
                guard let later else { return }
                let settled = later.settling
                later.settling = []
                Task {
                    for one in settled { await one.value }
                    later.whenDelivered?()
                    later.whenDelivered = nil
                }
            }
        }
    }
}
