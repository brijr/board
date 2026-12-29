import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers

/// Stands in for Board, as the phone hears it: pictures by what is in them, and one message for each key.
private final class FakeBoard: URLProtocol, @unchecked Sendable {
    struct State {
        var isThere = true
        /// It gets there, and the word back is lost.
        var losesWord = false
        var refuses: String?
        var uploads = 0
        var images: Set<String> = []
        var messages: [String: [String: Any]] = [:]
        var tries = 0
    }
    nonisolated(unsafe) private static var states: [String: State] = [:]
    private static let lock = NSLock()
    static func with<T>(_ host: String, _ body: (inout State) -> T) -> T {
        lock.withLock { body(&states[host, default: State()]) }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        let body = request.httpBody ?? request.httpBodyStream.map(Self.all) ?? Data()
        let (status, said) = Self.with(url.host()!) { state -> (Int, [String: Any]) in
            guard state.isThere else { return (0, [:]) }
            switch url.path() {
            case "/api/images":
                state.uploads += 1
                let id = "img_" + SHA256.hash(data: body).map { String(format: "%02x", $0) }.joined().prefix(20)
                state.images.insert(id)
                return (state.losesWord ? 0 : 201, ["id": id])
            case "/api/t3/action":
                state.tries += 1
                if let why = state.refuses { return (409, ["ok": false, "error": why]) }
                let sent = try! JSONSerialization.jsonObject(with: body) as! [String: Any]
                let missing = Set(sent["images"] as? [String] ?? []).subtracting(state.images)
                if !missing.isEmpty { return (400, ["ok": false, "error": "no uploaded image"]) }
                state.messages[sent["key"] as! String] = sent
                return (state.losesWord ? 0 : 200, ["ok": true])
            case let path where path.hasPrefix("/api/sent/"):
                return (200, ["sent": state.messages[url.lastPathComponent] != nil])
            default: return (404, [:])
            }
        }
        guard status > 0 else { return client!.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost)) }
        client!.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: said))
        client!.urlProtocolDidFinishLoading(self)
    }

    private static func all(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 65536)
        while case let n = stream.read(&buffer, maxLength: buffer.count), n > 0 { data.append(contentsOf: buffer[..<n]) }
        return data
    }
}

private func agent(_ id: String, _ project: String = "shop", _ title: String = "Prices") -> Agent {
    Agent(host: "studio", id: id, project: project, title: title, agent: "claude", updatedAt: "")
}

@MainActor
struct ParcelTests {
    private let host = UUID().uuidString.lowercased()
    private let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    private let heard = Heard()
    /// What the person was told.
    private final class Heard { var words: [String] = [] }

    private func address(_ host: String) -> URL { URL(string: "https://\(host)/")! }

    /// As the app has them while the phone is on `now`.
    private func parcels(on now: String? = nil) -> Parcels {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FakeBoard.self]
        let session = URLSession(configuration: config)
        let now = address(now ?? host)
        return Parcels(
            kept: Kept(file: folder.appending(path: "parcels.json"), empty: []), folder: folder,
            server: { Board(url: $0, session: session) }, on: { now },
            say: Say(this: { [heard] title, body, _, _ in heard.words.append("\(title): \(body)") }, takeBack: { _ in }))
    }
    private func board<T>(_ body: (inout FakeBoard.State) -> T) -> T { FakeBoard.with(host, body) }

    /// With pictures that are really there.
    private func parcel(_ text: String, pictures: Int, at: Date = .now) throws -> Parcel {
        var parcel = Parcel(text, to: agent("t1"), on: address(host), now: at)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        for n in 0..<pictures {
            let data = Data("\(text) \(n)".utf8)
            let file = "\(parcel.key)-\(n).png"
            try data.write(to: folder.appending(path: file))
            let id = "img_" + SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined().prefix(20)
            parcel.pictures.append(.init(file: file, id: id))
        }
        return parcel
    }
    private var files: [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: folder.path())) ?? []).filter { $0.hasSuffix(".png") }
    }

    @Test func `it is kept with its pictures through a failed send, and goes out once`() async throws {
        let parcel = try parcel("Look", pictures: 2)
        board { $0.isThere = false }
        // From the Share menu, which iOS then stops
        let menu = parcels()
        await menu.queue.add(parcel)
        #expect(await menu.queue.deliver(parcel.key) == .unreachable)
        #expect(files.count == 2)

        // From the app, a while later
        let app = parcels()
        #expect(await app.queue.waiting == [parcel])
        await app.flush()
        #expect(files.count == 2)
        board { $0.isThere = true }
        await app.flush()
        #expect(board { $0.messages.count } == 1)
        let sent = board { $0.messages[parcel.key]! }
        #expect(sent["message"] as? String == "Look")
        #expect(sent["action"] as? String == "send")
        #expect(sent["host"] as? String == "studio")
        #expect(sent["threadId"] as? String == "t1")
        #expect(sent["images"] as? [String] == parcel.pictures.map(\.id))
        #expect(files.isEmpty)
        #expect(await app.queue.waiting.isEmpty)
        await app.flush()
        #expect(board { $0.tries } == 1)
        #expect(heard.words.isEmpty)
    }

    @Test func `a picture that waits never goes to another board`() async throws {
        let parcel = try parcel("Look", pictures: 1)
        let demo = "demo-\(host)"
        board { $0.isThere = false }
        await parcels().queue.add(parcel)
        // The phone moves on to one that is there
        let app = parcels(on: demo)
        await app.flush()
        #expect(FakeBoard.with(demo) { $0.uploads + $0.tries } == 0)
        #expect(files.count == 1)
        board { $0.isThere = true }
        await app.flush()
        #expect(board { $0.messages.count } == 1)
        #expect(FakeBoard.with(demo) { $0.uploads + $0.tries } == 0)
        #expect(files.isEmpty)
    }

    @Test func `a picture that Board has doesn't go up again`() async throws {
        let parcel = try parcel("Look", pictures: 2)
        let parcels = parcels()
        await parcels.queue.add(parcel)
        board { $0.losesWord = true }
        #expect(await parcels.queue.deliver(parcel.key) == .unreachable)
        #expect(board { $0.uploads } == 1)
        board { $0.losesWord = false }
        #expect(await parcels.queue.deliver(parcel.key) == .sent)
        // The first one twice, because no word of it came back
        #expect(board { $0.uploads } == 3)

        let next = try self.parcel("Again", pictures: 1)
        await parcels.queue.add(next)
        let kept = Kept<[Parcel]>(file: folder.appending(path: "parcels.json"), empty: [])
        try kept.change { $0[0].pictures[0].isUp = true }
        _ = board { $0.images.insert(next.pictures[0].id) }
        #expect(await parcels.queue.deliver(next.key) == .sent)
        #expect(board { $0.uploads } == 3)
    }

    @Test func `the same one from two processes counts once`() async throws {
        let parcel = try parcel("Look", pictures: 1)
        let (menu, app) = (parcels(), parcels())
        await menu.queue.add(parcel)
        async let a = menu.queue.deliver(parcel.key)
        async let b = app.queue.deliver(parcel.key)
        _ = await (a, b)
        #expect(board { $0.messages.count } == 1)
        #expect(await app.queue.waiting.isEmpty)
    }

    @Test func `one that is turned down lets go of its pictures`() async throws {
        let parcel = try parcel("Look", pictures: 1)
        let parcels = parcels()
        await parcels.queue.add(parcel)
        board { $0.refuses = "That thread is gone." }
        await parcels.flush()
        #expect(files.isEmpty)
        #expect(await parcels.queue.waiting.isEmpty)
        await parcels.flush()
        #expect(board { $0.tries } == 1)
        #expect(heard.words == ["Not sent: That thread is gone. Your picture was for “Prices”."])
    }

    @Test func `after 12 hours it doesn't go out by itself`() async throws {
        let parcel = try parcel("Look", pictures: 1, at: .now.addingTimeInterval(-13 * 3600))
        let parcels = parcels()
        await parcels.queue.add(parcel)
        guard case .refused(let why) = await parcels.queue.deliver(parcel.key) else { return #expect(Bool(false)) }
        #expect(why.contains("12 hours"))
        #expect(board { $0.tries + $0.uploads } == 0)
    }
}

struct AgentTests {
    @Test func `the last one you sent to comes first, then the last active`() {
        let agents = ["a", "b", "c"].map { agent($0) }
        #expect(Agent.ordered(agents, last: "c").map(\.id) == ["c", "a", "b"])
        #expect(Agent.ordered(agents, last: "gone").map(\.id) == ["a", "b", "c"])
        #expect(Agent.ordered(agents, last: nil).map(\.id) == ["a", "b", "c"])
    }

    @Test func `finds by any of its names`() {
        let one = agent("a", "storefront", "Port the settings page")
        #expect(one.matches("store"))
        #expect(one.matches("page claude"))
        #expect(one.matches("STOREFRONT  studio"))
        #expect(!one.matches("page codex"))
    }
}

struct ShrinkTests {
    private let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)

    @Test(arguments: [
        ("an iPhone's screen", 1320, 2868, 1), ("an iPad's", 2064, 2752, 1), ("a photo", 4032, 3024, 2),
        ("a large photo", 8064, 6048, 4), ("a computer's screen", 5120, 2880, 2), ("a long page", 1320, 20000, 2), ("a small one", 40, 40, 1),
    ] as [(String, Double, Double, Double)])
    func `words stay readable`(_ what: String, _ width: Double, _ height: Double, _ factor: Double) {
        #expect(Shrink.factor(width, height) == factor)
    }

    private func made(_ width: Int, _ height: Int, _ type: UTType) throws -> URL {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let context = try #require(CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(red: 1, green: 0.5, blue: 0, alpha: 1)
        context.fill([CGRect(x: 0, y: 0, width: width / 2, height: height)])
        let file = folder.appending(path: "in.\(type.preferredFilenameExtension!)")
        let to = try #require(CGImageDestinationCreateWithURL(file as CFURL, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(to, try #require(context.makeImage()), nil)
        #expect(CGImageDestinationFinalize(to))
        return file
    }

    @Test func `a screenshot keeps every pixel, under the name Board gives it`() throws {
        let file = try made(1320, 2868, .png)
        let picture = try Shrink(file).write(to: folder)
        let data = try Data(contentsOf: folder.appending(path: picture.file))
        #expect(data == (try Clean.picture(Data(contentsOf: file))))
        #expect(picture.file.hasSuffix(".png"))
        #expect(picture.id == "img_" + SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined().prefix(20))
    }

    @Test func `what Board doesn't take becomes a JPEG, and a large one gets smaller`() throws {
        let picture = try Shrink(made(4032, 3024, .heic)).write(to: folder)
        #expect(picture.file.hasSuffix(".jpeg"))
        let made = try Shrink(folder.appending(path: picture.file))
        #expect((made.width, made.height) == (2016, 1512))
    }

    @Test func `the small one to look at outlives the file`() throws {
        let file = try made(1320, 2868, .png)
        let shown = try #require(try Shrink(file).preview())
        try FileManager.default.removeItem(at: file)
        let context = try #require(CGContext(
            data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.draw(shown, in: CGRect(x: 0, y: 0, width: 2, height: 1))
        #expect(try #require(context.data).load(as: UInt8.self) > 200)
    }

    @Test func `something that is no picture is turned down`() throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appending(path: "in.png")
        try Data("no".utf8).write(to: file)
        #expect(throws: Shrink.Failure.self) { try Shrink(file) }
    }
}
