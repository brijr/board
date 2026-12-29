import Foundation
import JavaScriptCore
import Testing

/// What arrives when the page sends `message`, as JavaScript.
private func received(_ message: String) throws -> Tabs {
    let sent = try #require(JSContext()?.evaluateScript("(\(message))")?.toDictionary() as? [String: Any])
    return Tabs(sent)
}

@Test func `the bar shows what the page says`() throws {
    let search = try received("{ name: 'tabs', current: 'search', waiting: 3, shown: true }")
    #expect(search.current == .search)
    #expect(search.waiting == 3)
    #expect(search.isShown)

    let covered = try received("{ name: 'tabs', current: 'search', waiting: 3, shown: false }")
    #expect(!covered.isShown)
    #expect(covered != search)
}

@Test func `the bar stays away unless the page asks for it`() throws {
    #expect(try !received("{ name: 'tabs' }").isShown)
    #expect(try !received("{ name: 'tabs', current: 'home', shown: 'yes' }").isShown)
}

@Test func `a newer page with a tab the app doesn't know still has a bar`() throws {
    let tabs = try received("{ name: 'tabs', current: 'archive', waiting: 1, shown: true }")
    #expect(tabs.current == nil)
    #expect(tabs.isShown)
}

@Test func `tasks have a tab once the page says that it has them`() throws {
    let page = try received("{ name: 'tabs', current: 'tasks', waiting: 1, tasks: 2, shown: true }")
    #expect(page.current == .tasks)
    #expect(page.tasks == 2)
    #expect(page.all == [.home, .tasks, .search, .settings])
    // None of them is new
    #expect(try received("{ name: 'tabs', current: 'home', waiting: 0, tasks: 0, shown: true }").all.contains(.tasks))

    // A tap on it would lead nowhere on a page from before them
    let old = try received("{ name: 'tabs', current: 'home', waiting: 1, shown: true }")
    #expect(old.all == [.home, .search, .settings])
    #expect(old.isShown)
}

@Test func `the page hears that the app has a bar, and what was tapped`() throws {
    let page = try #require(JSContext())
    page.evaluateScript("""
        var window = this, heard = []
        function CustomEvent(type, { detail }) { this.type = type; this.detail = detail }
        window.dispatchEvent = (event) => heard.push(event.type + ' ' + event.detail)
        """)
    page.evaluateScript(Tabs.announce)
    #expect(page.evaluateScript("window.bodoTabs === true && window.bodoTasks === true")?.toBool() == true)
    for tab in Tabs.Tab.allCases { page.evaluateScript(Tabs.tapped(tab)) }
    #expect(page.exception == nil)
    #expect(page.evaluateScript("heard.join()")?.toString() == "bodo:tab home,bodo:tab tasks,bodo:tab search,bodo:tab settings")
}
