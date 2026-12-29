import Foundation
import Testing

struct DemoTests {
    @Test func `the app makes up an address of its own, as the demo expects it`() throws {
        let now = Date(timeIntervalSince1970: 1_798_502_400)
        let host = try #require(Demo.address(now: now).host())
        // `ID` in demo/worker.ts
        let match = try #require(host.wholeMatch(of: /([0-9a-z]{8})[0-9a-f]{24}-demo\.board\.systems/))
        #expect(Int(match.1, radix: 36) == 1_798_502_400_000)
        #expect(Demo.address(now: now) != Demo.address(now: now))
        // A name on the internet has no more than 63 letters between two dots
        #expect(host.prefix { $0 != "." }.count <= 63)
    }

    @Test(arguments: [
        ("https://demo.board.systems/", true),
        ("https://mjrqk1c0000102030405060708090a0b-demo.board.systems/", true),
        ("https://board.systems/", false),
        ("https://notdemo.board.systems/", false),
        ("https://demo.board.systems.example.com/", false),
        ("https://board.example.ts.net/", false),
    ]) func `it knows the demo from other boards`(address: String, isDemo: Bool) {
        #expect(Demo.isDemo(URL(string: address)) == isDemo)
    }

    @Test func `no other board can say something that isn't scrambled`() throws {
        var question = Message(tag: "t", title: "shop: claude", body: "Ship it?\nYes / No")
        question.answers = .init(to: Target(kind: .post, postId: "p"), choices: ["Yes", "No"], unlock: false)
        let info: [AnyHashable: Any] = ["demo": try JSONEncoder().encode(question)]
        #expect(Demo.message(in: info, on: Demo.address()) == question)
        #expect(Demo.message(in: info, on: URL(string: "https://board.example.ts.net/")) == nil)
        #expect(Demo.message(in: info, on: nil) == nil)
    }
}
