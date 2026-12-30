import { afterEach, describe, expect, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import type { AccessState } from "../src/shared/access";
import type { AgentHookSummary, BoardState, T3NodeSummary, T3SignInStatus } from "../src/shared/types";
import type { AppOffer } from "../src/web/iphone";
import { Advanced } from "../src/web/components/Advanced";
import { Computers } from "../src/web/components/Computers";
import { OtherNetworks } from "../src/web/components/OtherNetworks";
import { SettingsPage, type SettingsPageProps } from "../src/web/components/SettingsPage";
import { createPages, placeIn, SETTINGS_PAGES, type SettingsPageId } from "../src/web/pages";
import { tabTap } from "../src/web/tabs";

const nothing = () => {};
const far = "2099-01-25T12:00:00.000Z";
const past = "2026-01-27T12:00:00.000Z";

const computer = (host: string, signIn?: T3SignInStatus, more: Partial<T3NodeSummary> = {}): T3NodeSummary => ({
  host, t3Url: null, relayUrl: null, syncedAt: past, online: true, projectCount: 0, activeThreadCount: 0, projects: [],
  ...(signIn && { signIn }), ...more,
});
const hook = (agent: string, lastError: string | null = null): AgentHookSummary => ({
  agent, url: `https://${agent}.example.com/hook`, hasSecret: false, events: [], createdAt: past, updatedAt: past,
  lastSentAt: lastError && past, lastStatus: null, lastError,
});
const board = (more: Partial<BoardState> = {}): BoardState => ({
  generatedAt: past, boardUrl: "https://board.example.ts.net", mcpUrl: "https://board.example.ts.net/mcp", hubHost: "studio",
  needsYou: [], todos: [], now: { t3Threads: [], agents: [] }, stream: [], undelivered: [],
  nodes: [computer("studio", { state: "on", until: far }, { activeThreadCount: 3 }), computer("office", { state: "off" })],
  hooks: [hook("ops-agent")],
  alwaysYes: [],
  settings: { agentsWake: true, whenBusy: "wait", quietHours: { on: false, from: "00:00", to: "07:00", zone: null }, linkPreviews: true },
  ...more,
});

const draw = (path: readonly SettingsPageId[], props: Partial<SettingsPageProps> = {}) =>
  renderToString(
    createElement(SettingsPage, {
      state: board(), version: "1.2.3", path, onOpen: nothing, onUp: nothing, onBack: nothing, onRefresh: async () => {},
      onShortcuts: nothing, alertsEnabled: true, alertsHint: "", onToggleAlerts: nothing, pushOn: true, alertsThrough: null, testHint: null,
      onTestAlert: nothing, showsQuestion: true, onToggleQuestion: nothing, ...props,
    })
  );
/** The pages under the one that shows are there too, out of sight. */
const shown = (html: string) => html.slice(html.lastIndexOf('<div data-level=""'));
const words = (html: string) =>
  html.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, "\n").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .split("\n").map((line) => line.trim()).filter(Boolean);
const read = (path: readonly SettingsPageId[], props?: Partial<SettingsPageProps>) => words(shown(draw(path, props)));
const look = (node: ReactNode) => words(renderToString(node));
const opens = (html: string) => [...html.matchAll(/data-opens="(\w+)"/g)].map(([, id]) => id as SettingsPageId);

/** Every page you can get to by tapping, with what it says. */
function walk(props?: Partial<SettingsPageProps>): Record<string, string[]> {
  const pages: Record<string, string[]> = {};
  const go = (path: SettingsPageId[]) => {
    const html = shown(draw(path, props));
    const id = path.at(-1) ?? "first";
    if (pages[id]) return;
    pages[id] = words(html);
    for (const next of opens(html)) go([...path, next]);
  };
  go([]);
  return pages;
}

describe("what is where", () => {
  test("every setting can be reached from the first page", () => {
    const pages = walk({ state: board({ alwaysYes: [{ repo: "storefront", kind: "merge", createdAt: past }] }) });
    const has = (id: string, ...what: string[]) => expect(pages[id]).toEqual(expect.arrayContaining(what));

    has("first", "Notifications", "Appearance", "System", "Light", "Dark", "Keyboard shortcuts", "Connect an agent");
    has("first", "When an agent is busy", "Agents can wake each other", "Approvals", "Computers", "Advanced");
    has("notifications", "Allow notifications", "Show the question", "Send a test", "Quiet hours");
    has("busy", "Wait until it finishes", "Tell it right away");
    has("approvals", "merges in storefront", "Turn off");
    has("computers", "studio", "office", "Stop allowing", "Add a computer", "board join https://board.example.ts.net");
    has("advanced", "Web hooks", "Set up an agent by hand", "Link previews", "Version", "1.2.3");
    has("hooks", "ops-agent", "Test", "Edit", "Remove", "Add a web hook");
    has("manual", "MCP URL", "https://board.example.ts.net/mcp", "Claude Code", "Wake a terminal agent");
    // Two of them depend on what the board says about access and devices, and nothing leads to an empty page
    expect(Object.keys(pages).sort()).toEqual(["first", ...Object.keys(SETTINGS_PAGES).filter((id) => id !== "networks" && id !== "devices")].sort());
  });

  test("a page has its name on top and says where back goes", () => {
    const html = shown(draw(["advanced", "hooks"]));
    expect(words(html)[0]).toBe("Web hooks");
    expect(html).toContain('aria-label="Back to Advanced"');
    expect(shown(draw(["computers"]))).toContain('aria-label="Back to Settings"');
    // Those under it keep what was typed and picked in them
    expect(draw(["advanced", "hooks"]).match(/<div data-level="" hidden=""/g)).toHaveLength(2);
  });

  test("the first page says how things are, so you often need not open anything", () => {
    const first = (more: Partial<BoardState>, props?: Partial<SettingsPageProps>) => read([], { state: board(more), ...props });
    expect(first({})).toEqual(expect.arrayContaining(["On", "Wait", "Always ask", "2 online"]));
    expect(first({}, { alertsEnabled: false })).toContain("Off");
    expect(first({ nodes: [] })).toContain("None yet");
    expect(first({ nodes: [computer("garage", undefined, { online: false })] })).toContain("All asleep");
    expect(first({ alwaysYes: [{ repo: "docs", kind: "push", createdAt: past }] })).toContain("1 always yes");

    const now = { settings: { agentsWake: true, whenBusy: "now" as const } };
    expect(first(now)).toContain("Tell it right away");
    expect(first({ ...now, nodes: [computer("office", { state: "off" })] })).toContain("Starts once you allow a computer.");
    const over = computer("office", { state: "ended", until: past });
    expect(first({ ...now, nodes: [over] })).toContain("Allow office again.");
    expect(first({ ...now, nodes: [over, computer("mini", { state: "ended" })] })).toContain("Allow 2 of them again.");
    // It makes no difference while everything waits
    expect(first({ nodes: [over] }).join()).not.toContain("again.");
  });

  test("an older board leaves out what it doesn't have", () => {
    const { settings: _, alwaysYes: __, hooks: ___, ...old } = board({ nodes: [computer("studio")] });
    const pages = walk({ state: old });
    expect(pages.first).not.toContain("When an agent is busy");
    expect(pages.first).not.toContain("Agents can wake each other");
    expect(pages.first).toEqual(expect.arrayContaining(["Always ask", "1 online"]));
    expect(pages.computers!.join()).not.toContain("Allow");
    expect(pages.advanced).toContain("None");
    expect(pages.advanced).not.toContain("Link previews");
    // One that knows the setting, and no computer that could be allowed
    expect(read([], { state: board({ nodes: [computer("studio")] }) })).not.toContain("When an agent is busy");
  });
});

describe("notifications", () => {
  test("say why they aren't on, and offer a test only where it can arrive", () => {
    const off = read(["notifications"], { alertsEnabled: false, pushOn: false });
    expect(off).toContain("Get one when an agent needs you.");
    expect(off).not.toContain("Show the question");
    expect(read(["notifications"], { alertsEnabled: false, pushOn: false, alertsHint: "Notifications are blocked in browser settings." }))
      .toContain("Notifications are blocked in browser settings.");
    const open = read(["notifications"], { pushOn: false });
    expect(open).toEqual(expect.arrayContaining(["They only come while Board is open.", "Show the question"]));
    expect(open).not.toContain("Send a test");
  });

  test("say how the test went next to it", () => {
    expect(read(["notifications"], { testHint: { text: "No answer.", failed: true } })).toContain("No answer.");
    expect(read(["notifications"], { showsQuestion: false })).toContain("They only say which project and topic it is about.");
  });
});

describe("quiet hours", () => {
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const quiet = (more: object, props: Partial<SettingsPageProps> = {}) => {
    const settings = { ...board().settings!, quietHours: { on: true, from: "22:30", to: "06:15", zone: here, ...more } };
    return shown(draw(["notifications"], { state: board({ settings }), ...props }));
  };

  test("show their times only while they are on, also on a device without notifications", () => {
    const off = quiet({ on: false }, { alertsEnabled: false, pushOn: false });
    expect(words(off)).toContain("Let questions wait until the morning.");
    expect(off).not.toContain('type="time"');
    const on = quiet({}, { alertsEnabled: false, pushOn: false });
    expect([...on.matchAll(/<input[^>]*type="time"[^>]*>/g)].map(([tag]) => /value="([^"]*)"/.exec(tag)![1])).toEqual(["22:30", "06:15"]);
    expect(words(on)).not.toContain("Time zone");
  });

  test("say so when they go by the clock of another place", () => {
    const far = here === "Pacific/Kiritimati" ? "America/New_York" : "Pacific/Kiritimati";
    expect(words(quiet({ zone: far })).join(" ")).toContain(`They go by the time in ${far.split("/")[1]!.replace("_", " ")}. Use `);
    // Two names for the same time are no difference
    expect(words(quiet({ zone: here }))).not.toContain("Time zone");
  });

  test("aren't offered by a board that doesn't have them", () => {
    expect(read(["notifications"], { state: board({ settings: { agentsWake: true, whenBusy: "wait" } }) })).not.toContain("Quiet hours");
  });
});

describe("computers", () => {
  const nodes = [
    computer("render-box"),
    computer("old-laptop", { state: "on", until: far }, { online: false }),
    computer("studio", { state: "on", until: far }, { activeThreadCount: 5 }),
    computer("office", { state: "ended", until: past }),
    computer("mini", { state: "off" }),
    computer("laptop", { state: "partly" }),
    computer("shed", { state: "ended" }),
  ];
  const list = (whenBusy: "wait" | "now" | undefined, joinUrl: string | null = "https://board.example.ts.net") =>
    renderToString(createElement(Computers, { nodes, whenBusy, joinUrl, onRefresh: async () => {}, onOpen: nothing }));
  /** What the row of one computer says. */
  const row = (html: string, host: string) => [...html.matchAll(/<li.*?<\/li>/g)].map(([li]) => words(li)).find(([name]) => name === host)!.slice(1);

  test("each is there once, those that are on first", () => {
    const hosts = [...list("now").matchAll(/<li[^>]*>.*?<p[^>]*>([^<]+)<\/p>/g)].map(([, host]) => host);
    expect(hosts).toEqual(["laptop", "mini", "office", "render-box", "shed", "studio", "old-laptop"]);
    // Nowhere else in Settings either
    const pages = walk({ state: board({ nodes, settings: { agentsWake: true, whenBusy: "now" } }) });
    for (const { host } of nodes) expect(Object.values(pages).flat().filter((line) => line === host)).toEqual([host]);
  });

  test("each says how it is, and has a button only where there is something to do", () => {
    const now = list("now");
    expect(row(now, "studio")).toEqual(["5 running", "Busy agents are told right away until January 25.", "Stop allowing"]);
    expect(row(now, "laptop")).toEqual(["Online", "Not Full access, so some answers still wait.", "Stop allowing", "Allow again"]);
    expect(row(now, "mini")).toEqual(["Online", "Answers wait until you allow it.", "Allow"]);
    expect(row(now, "office")).toEqual(["Online", "Ran out on January 27, so answers wait again.", "Allow again"]);
    expect(row(now, "shed")).toEqual(["Online", "Turned off in T3, so answers wait again.", "Allow again"]);
    expect(row(now, "render-box")).toEqual(["Online"]);
    expect(row(now, "old-laptop")[0]).toStartWith("Asleep, seen ");
    expect(now).toContain('href="/api/t3/signin?host=mini"');
  });

  test("while everything waits there is nothing to allow, only something to take back", () => {
    const wait = list("wait");
    expect(row(wait, "mini")).toEqual(["Online"]);
    expect(row(wait, "studio")).toEqual(["5 running", "Allowed until January 25.", "Stop allowing"]);
  });

  test("allowing one says what that gives Board, where you do it", () => {
    const warning = /Allowing a computer lets Board do anything in T3 there that you can\./;
    expect(words(list("now")).join(" ")).toMatch(warning);
    const plain = createElement(Computers, { nodes: [computer("studio")], whenBusy: "now", joinUrl: null, onRefresh: async () => {}, onOpen: nothing });
    expect(look(plain).join(" ")).not.toMatch(warning);
  });

  test("where only this computer can open the board, no other is told to join", () => {
    const at = (onlyHere: boolean) =>
      renderToString(createElement(Computers, { nodes: [], whenBusy: "wait", joinUrl: "http://127.0.0.1:3333", onlyHere, onRefresh: async () => {}, onOpen: nothing }));
    expect(words(at(true)).join(" ")).toContain("Only this computer can open Board so far.");
    expect(at(true)).not.toContain("board join");
    expect(opens(at(true))).toEqual(["networks"]);
    expect(at(false)).toContain("board join http://127.0.0.1:3333");
  });

  test("a new one needs a key when you are on another network yourself", () => {
    expect(words(list("now"))).toContain("board join https://board.example.ts.net");
    const away = list("now", null);
    expect(away).not.toContain("board join");
    expect(opens(away)).toEqual(["networks"]);
  });
});

test("link previews are under Advanced, and say what Board does", () => {
  const says = (linkPreviews: boolean) =>
    read(["advanced"], { state: board({ settings: { agentsWake: true, whenBusy: "wait", linkPreviews } }) }).join(" ");
  expect(says(true)).toContain("Board opens a public page once, when an agent posts it");
  expect(says(false)).toContain("Board opens nothing.");
});

describe("other networks", () => {
  const away = (more: Partial<AccessState> = {}): AccessState => ({ addresses: ["https://192.0.2.10:4848"], you: null, entries: [], ...more });
  const advanced = (access: AccessState | null, more: { hooks?: AgentHookSummary[]; app?: AppOffer } = {}) =>
    renderToString(createElement(Advanced, { hooks: [], access, byHand: !access?.you, linkPreviews: true, onLinkPreviews: nothing, app: null, boardUrl: "https://board.example.ts.net", version: "1.2.3", onOpen: nothing, ...more }));

  test("are under Advanced, open or closed, unless the board doesn't say", () => {
    expect(opens(advanced(away()))).toEqual(["hooks", "manual", "networks"]);
    expect(words(advanced(away()))).toContain("Open");
    expect(words(advanced(away({ addresses: [] })))).toContain("Closed");
    expect(opens(advanced(null))).toEqual(["hooks", "manual"]);
    // The lines there have no key in them
    expect(opens(advanced(away({ you: "d1" })))).toEqual(["hooks", "networks"]);
  });

  test("say how to open them, and then who has access", () => {
    const page = (access: AccessState) => look(createElement(OtherNetworks, { access, onRefresh: async () => {} }));
    expect(page(away({ addresses: [] }))).toContain("board network on");
    const closed = (onlyHere: boolean) => look(createElement(OtherNetworks, { access: away({ addresses: [] }), onlyHere, onRefresh: async () => {} })).join(" ");
    expect(closed(false)).toContain("Only this computer and your tailnet reach Board.");
    expect(closed(true)).toContain("Closed. Only this computer reaches Board.");
    expect(closed(true)).not.toContain("tailnet");
    const open = page(away({ entries: [{ id: "a1", name: "ci", kind: "agent", createdAt: past, usedAt: null, usedFrom: null }] }));
    expect(open).toEqual(expect.arrayContaining(["Add an agent", "Add a device", "Add a computer", "Who has access", "ci", "Remove", "Addresses"]));
    expect(page(away())).toContain("Nobody yet. This computer and your tailnet need no key.");
  });

  test("a web hook that didn't get through says so before you look for it", () => {
    const failed = advanced(null, { hooks: [hook("ops-agent"), hook("release-lead", "HTTP 500")] });
    expect(words(failed)).toEqual(expect.arrayContaining(["2", "One didn't get through last time."]));
    expect(words(advanced(null, { hooks: [hook("ops-agent")] })).join()).not.toContain("get through");
  });
});

describe("in the iPhone app", () => {
  const page = globalThis as { webkit?: unknown; window?: unknown };
  const before = page.window;
  afterEach(() => {
    delete page.webkit;
    if (before === undefined) delete page.window;
    else page.window = before;
  });

  test("the address of the board can be changed, and in a browser there is none to change", () => {
    expect(read([])).not.toContain("Address");
    page.webkit = { messageHandlers: { bodo: { postMessage: async () => null } } };
    page.window = { ...(before as object | undefined), location: { host: "board.example.ts.net", origin: "https://board.example.ts.net" } };
    expect(read([])).toEqual(expect.arrayContaining(["Address", "board.example.ts.net", "Change"]));
  });

  test("where notifications are turned on it says what they pass through, also before they are", () => {
    const says = (props: Partial<SettingsPageProps>) => read(["notifications"], props).join(" ");
    const through = "notifications pass through board.systems and Apple. They are scrambled, and only this iPhone can read them.";
    expect(says({ alertsThrough: "push.board.systems" })).toContain(through);
    expect(says({ alertsThrough: "push.board.systems", alertsEnabled: false, pushOn: false })).toContain(through);
    expect(says({ alertsThrough: "push.example.com" })).toContain("pass through push.example.com and Apple");
    // Straight to Apple, or in a browser
    expect(says({})).not.toContain("pass through");
  });

  test("on the demo there is a way out, and what has no use there says what it is for", () => {
    const pages = walk({ state: board({ demo: true, nodes: [computer("studio", { state: "on", until: far })] }) });
    expect(pages.first).toEqual(expect.arrayContaining(["This is a demo", "Get your own Board"]));
    for (const id of ["notifications", "hooks", "manual"]) expect(pages[id]?.join(" ")).toContain("Not in the demo. On your own Board");
    expect(pages.computers?.join(" ")).toContain("This one is made up.");
    expect(pages.computers).not.toContain("Add a computer");
    expect(pages.notifications?.join(" ")).toContain("quiet hours");
    expect(pages.notifications).not.toContain("Quiet hours");
    expect(walk().first).not.toContain("This is a demo");
  });
});

/** A browser's history, which goes back a moment after it is asked to. */
function fakeWindow(state: unknown = null) {
  const entries = [state];
  let at = 0;
  let asked: number[] = [];
  const listeners = new Set<() => void>();
  const history = {
    scrollRestoration: "auto",
    get state() {
      return entries[at];
    },
    pushState(next: unknown) {
      entries.splice(++at, Infinity, structuredClone(next));
    },
    replaceState(next: unknown) {
      entries[at] = structuredClone(next);
    },
    go: (by: number) => void asked.push(by),
    back: () => void asked.push(-1),
  };
  const win = {
    history,
    scrollY: 0,
    addEventListener: (_: string, listener: () => void) => void listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => void listeners.delete(listener),
  };
  return {
    win: win as unknown as Window,
    entries,
    where: () => at,
    scroll: (y: number) => void (win.scrollY = y),
    /** The browser gets round to it. */
    settle() {
      while (asked.length > 0) {
        const by = asked.shift()!;
        at = Math.max(0, at + by);
        for (const listener of listeners) listener();
      }
    },
  };
}

describe("back", () => {
  const inside = { page: "settings" as const };
  const start = (browser = fakeWindow(), keeps = true) => {
    const pages = createPages(browser.win, () => keeps);
    pages.subscribe(nothing);
    return { ...browser, pages };
  };

  test("leaves one page at a time, and each is where you scrolled to", () => {
    const { pages, win, scroll, settle } = start();
    const goBack = () => {
      const last = pages.read();
      win.history.back();
      settle();
      return [pages.read().page, ...pages.read().path, pages.scrollFrom(last)];
    };
    scroll(700);
    pages.open("settings");
    scroll(90);
    const first = pages.read();
    pages.openInside("advanced");
    expect(pages.scrollFrom(first)).toBe(0);
    scroll(20);
    pages.openInside("hooks");
    expect(pages.read()).toEqual({ ...inside, path: ["advanced", "hooks"] });
    expect(goBack()).toEqual(["settings", "advanced", 20]);
    expect(goBack()).toEqual(["settings", 90]);
    expect(goBack()).toEqual([null, 700]);
  });

  test("the page's own way back is the same as the browser's", () => {
    const { pages, where, settle } = start();
    pages.open("settings");
    pages.openInside("computers");
    expect(where()).toBe(2);
    pages.up();
    // It shows at once, before the browser has moved
    expect(pages.read()).toEqual({ ...inside, path: [] });
    settle();
    expect(where()).toBe(1);
    pages.up();
    settle();
    expect([pages.read().page, where()]).toEqual([null, 0]);
  });

  test("from two pages deep, a tab leaves nothing behind to go back through", () => {
    const { pages, win, where, settle, scroll } = start();
    scroll(300);
    pages.open("settings");
    pages.openInside("advanced");
    pages.openInside("networks");
    // The first page again, from the bar
    pages.open("settings");
    settle();
    expect([pages.read(), where()]).toEqual([{ ...inside, path: [] }, 1]);
    pages.openInside("advanced");
    pages.openInside("networks");
    pages.open("tasks");
    settle();
    expect([pages.read().page, where(), (win.history.state as { page: string }).page]).toEqual(["tasks", 1, "tasks"]);
    const last = pages.read();
    win.history.back();
    settle();
    expect([pages.read().page, pages.scrollFrom(last)]).toEqual([null, 300]);
  });

  test("tapping on before the browser has gone back loses nothing", () => {
    const { pages, where, settle } = start();
    pages.open("settings");
    pages.openInside("advanced");
    pages.up();
    pages.openInside("computers");
    pages.up();
    pages.openInside("approvals");
    settle();
    expect([pages.read(), where()]).toEqual([{ ...inside, path: ["approvals"] }, 2]);
    pages.close();
    settle();
    expect([pages.read().page, where()]).toEqual([null, 0]);
  });

  test("a reload stays on the page, and back still works", () => {
    const browser = fakeWindow();
    const first = createPages(browser.win, () => true);
    browser.scroll(400);
    first.open("settings");
    first.openInside("advanced");
    first.openInside("manual");
    const { pages, win, settle } = start(browser);
    expect(pages.read()).toEqual({ ...inside, path: ["advanced", "manual"] });
    pages.up();
    settle();
    pages.up();
    settle();
    const last = pages.read();
    win.history.back();
    settle();
    expect([pages.read().page, pages.scrollFrom(last)]).toEqual([null, 400]);
  });

  test("without a history, as on the Home Screen, it goes the same way", () => {
    const { pages, entries } = start(fakeWindow(), false);
    pages.open("settings");
    pages.openInside("advanced");
    pages.openInside("hooks");
    expect(entries).toHaveLength(1);
    // And a reload finds the page again
    expect(placeIn(entries[0])).toEqual({ ...inside, path: ["advanced", "hooks"] });
    pages.up();
    expect(pages.read().path).toEqual(["advanced"]);
    pages.close();
    expect(entries).toEqual([null]);
  });

  test("a page this version doesn't have shows what it was opened from", () => {
    expect(placeIn({ page: "settings", path: ["advanced", "gone", "hooks"] })).toEqual({ ...inside, path: ["advanced"] });
    expect(placeIn({ page: "settings", path: ["toString"] })).toEqual({ ...inside, path: [] });
    expect(placeIn({ page: "machines" })).toEqual({ page: null, path: [] });
    expect(placeIn(null)).toEqual({ page: null, path: [] });
    // From before there were pages inside
    const { pages, win, settle } = start(fakeWindow({ page: "settings", from: 250 }));
    expect(pages.read()).toEqual({ ...inside, path: [] });
    const last = pages.read();
    win.history.replaceState(null, "");
    win.history.go(0);
    settle();
    expect([pages.read().page, pages.scrollFrom(last)]).toEqual([null, 250]);
  });

  test("Settings in the bar goes to the first page, then to its top", () => {
    expect(tabTap("settings", "home", false)).toBe("go");
    expect(tabTap("settings", "settings", true)).toBe("first page");
    expect(tabTap("settings", "settings", false)).toBe("top");
    expect(tabTap("tasks", "settings", true)).toBe("go");
    expect(tabTap("search", "search", false)).toBe("go");
  });
});
