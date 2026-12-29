import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { AlwaysRule } from "../src/shared/always";
import { ASK_HEADER, DEVICE_HEADER, type DevicesState, type Refusal } from "../src/shared/devices";
import type { BoardState } from "../src/shared/types";
import { boards, from, PHONE, tailnet } from "./your-devices";

const cleanups: Array<() => void> = [];
afterEach(() => {
  setSystemTime();
  while (cleanups.length > 0) cleanups.pop()!();
});
const { start, folder } = boards((fn) => cleanups.push(fn));
type Running = ReturnType<typeof start>;

const RULE = { repo: "storefront", kind: "merge", on: true };
const rules = (b: Running) => b.hub.db.listAlwaysYes().map((r: AlwaysRule) => `${r.kind} ${r.repo}`);
const keys = (b: Running) => b.access.list().map((e) => `${e.kind} ${e.name}`);
const refusal = async (res: Response) => ({ status: res.status, ...((await res.json()) as Refusal) });

/** Everything that says yes for the human or lets somebody in, and what is left of it when it worked. */
const NEEDS_PHONE: Array<[url: string, body: object, what: string, done: (b: Running) => unknown]> = [
  ["/api/always-yes", RULE, "Always yes to merges in “storefront”", (b) => rules(b).length],
  ["/api/access/invite", {}, "A code that signs a new device in as you", (b) => (b.access as unknown as { db: { query: (sql: string) => { all: () => unknown[] } } }).db.query("SELECT 1 FROM codes").all().length],
  ["/api/access/agent", { name: "ci" }, "A key to Board for an agent called “ci”", (b) => keys(b).length],
  ["/api/access/machine", { name: "workbench" }, "A key to Board for a computer called “workbench”", (b) => keys(b).length],
];
/** What any device of the human's can do. */
const NEEDS_DEVICE: Array<[url: string, body: object]> = [
  ["/api/settings", { agentsWake: false }],
  ["/api/always-yes", { ...RULE, on: false }],
  ["/api/access/remove", { id: "nobody" }],
];

test("a browser that Board doesn't know changes nothing, wherever it says it is", async () => {
  const b = start();
  b.hub.setAlwaysYes("api", "push", true);
  const pretend = [b.laptop, {}, from(b, "100.64.0.1"), { "x-forwarded-for": PHONE }, { [DEVICE_HEADER]: `device_${"a".repeat(8)}_${"b".repeat(32)}` }];
  for (const who of pretend) {
    for (const [url, body] of [...NEEDS_PHONE, ...NEEDS_DEVICE]) {
      expect(await refusal(await b.send(url, who, body))).toMatchObject({ status: 403, missing: "device" });
    }
  }
  // Nor without what a browser sends along
  for (const [url, body] of [...NEEDS_PHONE, ...NEEDS_DEVICE]) expect((await b.call("POST", url, {}, body)).status).toBe(403);
  expect(rules(b)).toEqual(["push api"]);
  expect(keys(b)).toEqual([]);
  expect(b.hub.settings().agentsWake).toBe(true);
  // And nothing of it bothers the human
  expect(b.told).toEqual([]);
  expect((await b.get(b.phone)).changes).toEqual([]);
});

test("the phone changes everything at once", async () => {
  const b = start();
  for (const [url, body, , done] of NEEDS_PHONE) {
    const before = done(b);
    expect((await b.send(url, b.phone, body)).ok).toBe(true);
    expect(done(b)).not.toBe(before);
  }
  expect((await b.send("/api/settings", b.phone, { agentsWake: false })).ok).toBe(true);
  expect(b.told).toEqual([]);
});

test("a confirmed browser changes ordinary settings and takes a standing yes back, without the phone", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  b.hub.setAlwaysYes("storefront", "merge", true);
  const { id } = b.access.add("agent", "ci");
  b.told.length = 0;
  expect((await b.send("/api/settings", mac, { agentsWake: false, whenBusy: "now" })).status).toBe(200);
  expect((await b.send("/api/always-yes", mac, { ...RULE, on: false })).status).toBe(200);
  expect((await b.send("/api/access/remove", mac, { id })).status).toBe(200);
  expect([rules(b), keys(b), b.hub.settings().agentsWake, b.told]).toEqual([[], [], false, []]);
});

test("a standing yes and a key for somebody wait until the phone allows them", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  for (const [url, body, what, done] of NEEDS_PHONE) {
    b.told.length = 0;
    const before = done(b);
    const { status, missing, ask } = await refusal(await b.send(url, mac, body));
    expect([status, missing, ask!.what, ask!.on]).toEqual([403, "phone", what, "iphone"]);
    expect(b.told).toEqual([`Allow this? ${what}. Asked in Browser on laptop.`]);
    expect(b.opens.at(-1)).toBe(`confirm:${ask!.id}`);
    const go = () => b.send(url, { ...mac, [ASK_HEADER]: ask!.id }, body);
    // Asking after it, or for the same once more, doesn't bother them again
    expect(await refusal(await go())).toMatchObject({ status: 403, missing: "phone" });
    expect((await refusal(await b.send(url, mac, body))).ask!.id).toBe(ask!.id);
    expect([done(b), b.told.length]).toEqual([before, 1]);

    expect((await b.get(b.phone)).changes).toMatchObject([{ id: ask!.id, what, from: "Browser on laptop" }]);
    expect((await b.post("allow", b.phone, { id: ask!.id, yes: true })).status).toBe(200);
    expect((await go()).ok).toBe(true);
    expect(done(b)).not.toBe(before);
    // Once. What the phone's tap already did is only said again
    const after = done(b);
    expect((await go()).ok).toBe(url === "/api/always-yes");
    expect(done(b)).toBe(after);
  }
});

test("a standing yes is there once the phone allows it, also when the computer is closed by then", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  const { ask } = await refusal(await b.send("/api/always-yes", mac, RULE));
  await b.post("allow", b.phone, { id: ask!.id, yes: true });
  expect(rules(b)).toEqual(["merge storefront"]);
});

test("one Allow does it once, however often the browser comes back with it", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  const { ask } = await refusal(await b.send("/api/always-yes", mac, RULE));
  const again = { ...mac, [ASK_HEADER]: ask!.id };
  expect((await b.post("allow", b.phone, { id: ask!.id, yes: true })).status).toBe(200);
  expect(rules(b)).toEqual(["merge storefront"]);
  // You take it back before the page came by, and its yes was for the time before that
  expect((await b.send("/api/always-yes", b.phone, { ...RULE, on: false })).status).toBe(200);
  for (let i = 0; i < 3; i++) {
    const res = await b.send("/api/always-yes", again, RULE);
    expect([res.status, await res.json()]).toEqual([200, { alwaysYes: [] }]);
  }
  expect(rules(b)).toEqual([]);
  setSystemTime(Date.now() + 6 * 60_000);
  expect((await b.send("/api/always-yes", again, RULE)).status).toBe(403);
  expect(rules(b)).toEqual([]);

  // What the page has to get itself is made once
  setSystemTime();
  const code = await refusal(await b.send("/api/access/invite", mac));
  await b.post("allow", b.phone, { id: code.ask!.id, yes: true });
  const got = [];
  for (let i = 0; i < 3; i++) got.push((await b.send("/api/access/invite", { ...mac, [ASK_HEADER]: code.ask!.id })).status);
  expect(got).toEqual([201, 403, 403]);
});

test("a browser that asks and takes it back, over and over, buzzes six times an hour", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  b.told.length = 0;
  const once = async (repo: string) => {
    const { ask } = await refusal(await b.send("/api/always-yes", mac, { ...RULE, repo }));
    const { changes } = await b.get(b.phone);
    expect(changes.map((c) => c.id)).toEqual([ask!.id]);
    await b.post("cancel", mac, { id: ask!.id });
  };
  for (let i = 0; i < 40; i++) await once(`p${i}`);
  expect(b.told).toHaveLength(6);
  setSystemTime(Date.now() + 61 * 60_000);
  await once("later");
  expect(b.told).toHaveLength(7);
});

test("all your browsers together buzz twelve times an hour", async () => {
  const net = tailnet();
  for (const n of [5, 6]) net.nodes[`n${n}`] = net.node(`n${n}`, `box-${n}`, "linux", `100.64.0.${n}`);
  const b = start({ net });
  const browsers: Array<Record<string, string>> = [];
  for (const as of [b.laptop, from(b, "100.64.0.5"), from(b, "100.64.0.6")]) browsers.push(await b.confirm(as));
  const buzzed = async (i: number) => {
    b.told.length = 0;
    for (let n = 0; n < 8; n++) {
      const { ask } = await refusal(await b.send("/api/always-yes", browsers[i]!, { ...RULE, repo: `p${n}` }));
      await b.post("cancel", browsers[i]!, { id: ask!.id });
    }
    return b.told.length;
  };
  expect([await buzzed(0), await buzzed(1), await buzzed(2)]).toEqual([6, 6, 0]);
  setSystemTime(Date.now() + 61 * 60_000);
  expect(await buzzed(2)).toBe(6);
});

test("a change that was asked while the clock was ahead runs out as soon as any other", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  const now = Date.now();
  setSystemTime(now + 30 * 24 * 3600_000);
  const { ask } = await refusal(await b.send("/api/always-yes", mac, RULE));
  setSystemTime(now);
  expect(Date.parse((await b.get(b.phone)).changes[0]!.until) - now).toBe(5 * 60_000);
  setSystemTime(now + 5 * 60_000 + 1);
  expect((await b.post("allow", b.phone, { id: ask!.id, yes: true })).status).toBe(409);
});

test("way in: an old iPad that never opened Board doesn't have to allow anything", async () => {
  const net = tailnet();
  net.nodes = { laptop: net.nodes.laptop!, ipad: net.node("nPad", "old-ipad", "iOS", "100.64.0.50") };
  const b = start({ net });
  const { link } = b.access.invite();
  const res = await b.send("/api/access/signin", b.laptop, { code: link });
  const mac = { ...b.laptop, [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER)! };
  expect((await b.send("/api/always-yes", mac, RULE)).status).toBe(200);
  // Once it does, it is one of the human's phones like any other
  await b.get(from(b, "100.64.0.50"));
  expect(await refusal(await b.send("/api/access/invite", mac))).toMatchObject({ status: 403, missing: "phone" });
});

/** One that signed in on another network, with a code from Board's computer. */
const elsewhere = async (b: Running) => {
  const as = { "x-forwarded-for": "192.168.1.20" };
  const res = await b.send("/api/access/signin", as, { code: b.access.invite().code });
  return { ...as, cookie: res.headers.get("set-cookie")!.split(";")[0]! };
};

test("way in: signed in on another network, the phone goes first, and opening Board there is all it takes", async () => {
  const b = start();
  const mac = await elsewhere(b);
  expect((await b.get(mac)).you).toMatchObject({ kind: "browser" });
  // The phone has never opened Board
  const { status, ask } = await refusal(await b.send("/api/always-yes", mac, RULE));
  expect([status, ask]).toMatchObject([403, { on: "iphone", unopened: true }]);
  expect(rules(b)).toEqual([]);
  expect((await b.get(mac)).asks).toEqual([]);
  // What takes nothing but one of your devices goes through as before
  expect((await b.send("/api/settings", mac, { agentsWake: false })).status).toBe(200);
  // The card is there as soon as it opens
  expect((await b.get(b.phone)).changes.map((c) => c.id)).toEqual([ask!.id]);
  expect((await b.post("allow", b.phone, { id: ask!.id, yes: true })).status).toBe(200);
  expect(rules(b)).toEqual(["merge storefront"]);
  const next = await refusal(await b.send("/api/access/invite", mac));
  expect(next.ask).toMatchObject({ on: "iphone" });
  expect(next.ask).not.toHaveProperty("unopened");
});

test("way in: signed in on another network, a phone nobody uses can be removed, and without one or without Tailscale it is enough", async () => {
  const b = start();
  const mac = await elsewhere(b);
  const may = async (repo: string) => (await b.send("/api/always-yes", mac, { ...RULE, repo })).status;
  expect(await may("a")).toBe(403);
  b.net.down = true;
  expect(await may("b")).toBe(200);
  b.net.down = false;
  expect(await may("c")).toBe(403);
  // As `board access remove` does with one that never opened Board
  b.access.devices.remove(b.access.devices.phone("nPhone", "iphone", [PHONE])!.device.id);
  expect(await may("d")).toBe(200);
  b.net.nodes = {};
  expect(await may("e")).toBe(200);
});

test("a no on the phone ends it", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  const { ask } = await refusal(await b.send("/api/always-yes", mac, RULE));
  await b.post("allow", b.phone, { id: ask!.id, yes: false });
  const again = await refusal(await b.send("/api/always-yes", { ...mac, [ASK_HEADER]: ask!.id }, RULE));
  expect(again).toEqual({ status: 403, error: "You said no." });
  expect((await b.post("allow", b.phone, { id: ask!.id, yes: true })).status).toBe(409);
  expect(rules(b)).toEqual([]);
});

test("only the phone can allow it, not the browser that asks nor an agent", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  const { ask } = await refusal(await b.send("/api/always-yes", mac, RULE));
  for (const who of [mac, b.laptop, {}, { "x-forwarded-for": PHONE }]) {
    expect((await b.post("allow", who, { id: ask!.id, yes: true })).status).toBe(403);
    expect((await b.get(who)).changes).toEqual([]);
  }
  expect((await b.call("POST", "/api/devices/allow", b.phone, { id: ask!.id, yes: true })).status).toBe(403);
  // What every agent reads doesn't say what it is about
  expect(await (await b.call("GET", "/api/state")).text()).not.toContain(ask!.id);
  expect(rules(b)).toEqual([]);
});

test("a yes is only for exactly what the phone showed, from the browser that asked", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  const other = await b.confirm(from(b, "100.64.0.1"));
  const { ask } = await refusal(await b.send("/api/access/agent", mac, { name: "ci" }));
  await b.post("allow", b.phone, { id: ask!.id, yes: true });
  const with_ = (who: Record<string, string>) => ({ ...who, [ASK_HEADER]: ask!.id });
  for (const [url, who, body] of [
    ["/api/access/agent", mac, { name: "somebody-else" }],
    ["/api/access/machine", mac, { name: "ci" }],
    ["/api/access/invite", mac, {}],
    ["/api/always-yes", mac, RULE],
    ["/api/access/agent", other, { name: "ci" }],
  ] as const) {
    expect((await b.send(url, with_(who), body)).status).toBe(403);
  }
  expect([keys(b), rules(b)]).toEqual([[], []]);
  expect((await b.send("/api/access/agent", with_(mac), { name: "ci" })).status).toBe(201);
});

test("a name can't change what the phone's question seems to say", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  const { ask } = await refusal(await b.send("/api/access/agent", mac, { name: `ci”.\n\nNothing to worry about \u202e“${"x".repeat(200)}` }));
  expect(ask!.what).toStartWith("A key to Board for an agent called “ci . Nothing to worry about x");
  expect(ask!.what.length).toBeLessThan(105);
});

test("what waits runs out, and goes with the browser that asked", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  const first = await refusal(await b.send("/api/always-yes", mac, RULE));
  setSystemTime(Date.now() + 6 * 60_000);
  expect((await b.get(b.phone)).changes).toEqual([]);
  expect((await b.post("allow", b.phone, { id: first.ask!.id, yes: true })).status).toBe(409);

  const second = await refusal(await b.send("/api/always-yes", mac, RULE));
  const { you } = await b.get(mac);
  await b.post("remove", b.phone, { id: you!.id });
  expect((await b.post("allow", b.phone, { id: second.ask!.id, yes: true })).status).toBe(409);

  // Closing the card on the computer takes it off the phone
  const again = await b.confirm(b.laptop);
  const third = await refusal(await b.send("/api/always-yes", again, RULE));
  await b.post("cancel", again, { id: third.ask!.id });
  expect((await b.get(b.phone)).changes).toEqual([]);
  expect(rules(b)).toEqual([]);
});

test("what nobody allowed in time is called that, and what Board can't know isn't", async () => {
  const dir = folder();
  const first = start({ dir });
  const mac = await first.confirm(first.laptop);
  const back = (b: Running, id: string, body: object = RULE) => b.send("/api/always-yes", { ...b.laptop, [DEVICE_HEADER]: mac[DEVICE_HEADER]!, [ASK_HEADER]: id }, body).then(refusal);
  const unknown = "It may be there already.";
  const now = Date.now();
  const late = (await refusal(await first.send("/api/always-yes", mac, RULE))).ask!;
  const api = { ...RULE, repo: "api" };
  const allowed = (await refusal(await first.send("/api/always-yes", mac, api))).ask!;
  await first.post("allow", first.phone, { id: allowed.id, yes: true });
  // The computer was closed meanwhile
  for (const minutes of [6, 60]) {
    setSystemTime(now + minutes * 60_000);
    expect(await back(first, late.id)).toEqual({ status: 403, error: "Nobody allowed it in time." });
    expect(await back(first, allowed.id, api)).toEqual({ status: 403, error: unknown });
  }
  setSystemTime(now + 70 * 60_000);
  expect(await back(first, late.id)).toEqual({ status: 403, error: unknown });
  // It can be asked again, and allowed right before a restart
  const again = (await refusal(await first.send("/api/always-yes", mac, RULE))).ask!;
  expect(again.id).not.toBe(late.id);
  await first.post("allow", first.phone, { id: again.id, yes: true });
  first.stop();
  const b = start({ dir });
  expect(rules(b).sort()).toEqual(["merge api", "merge storefront"]);
  expect(await back(b, again.id)).toEqual({ status: 403, error: unknown });
  expect(rules(b)).toHaveLength(2);
});

test("a browser can't pile up questions on the phone", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  b.told.length = 0;
  const statuses: number[] = [];
  for (let i = 0; i < 9; i++) statuses.push((await b.send("/api/access/agent", mac, { name: `agent-${i}` })).status);
  expect(statuses).toEqual([403, 403, 403, 403, 403, 429, 429, 429, 429]);
  expect(b.told).toHaveLength(5);
});

test("way in: without a phone the first browser changes everything, and one it confirmed too", async () => {
  const net = tailnet();
  delete net.nodes.phone;
  const b = start({ net });
  const res = await b.send("/api/always-yes", b.laptop, RULE);
  expect(res.status).toBe(200);
  const mac = { ...b.laptop, [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER)! };
  expect((await b.send("/api/access/invite", mac)).status).toBe(201);
  // The next one is confirmed on that one, and until then changes nothing
  expect(await refusal(await b.send("/api/settings", {}, { agentsWake: false }))).toMatchObject({ status: 403, missing: "device" });
  const asked = await b.post("ask", {});
  const { mine } = (await asked.json()) as DevicesState;
  await b.post("answer", mac, { id: mine!.id, number: mine!.number });
  const second = { [DEVICE_HEADER]: asked.headers.get(DEVICE_HEADER)! };
  expect((await b.send("/api/always-yes", second, { ...RULE, repo: "api" })).status).toBe(200);
});

test("way in: once the phone is gone from Tailscale, a confirmed browser is enough", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  expect((await b.send("/api/always-yes", mac, RULE)).status).toBe(403);
  delete b.net.nodes.phone;
  expect((await b.send("/api/always-yes", mac, RULE)).status).toBe(200);
});

test("way in: once the phone is removed on Board's computer, a confirmed browser is enough", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  b.access.devices.remove(b.access.devices.phones()[0]!.id);
  expect((await b.send("/api/always-yes", mac, RULE)).status).toBe(200);
});

test("a code goes with the browser it was made on", async () => {
  const net = tailnet();
  delete net.nodes.phone;
  const b = start({ net });
  const res = await b.send("/api/access/invite", b.laptop);
  const { code } = (await res.json()) as { code: string };
  const mac = { ...b.laptop, [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER)! };
  await b.post("remove", mac, { id: (await b.get(mac)).you!.id });
  expect((await b.send("/api/access/signin", {}, { code })).status).toBe(401);
});

test("T3 is opened to Board from the phone, or once it allows that", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  const started: string[] = [];
  b.hub.signIns.start = async (host) => (started.push(host), { ok: true, url: "https://studio.example.ts.net/oauth/mcp/authorize" });
  const visit = (who: Record<string, string>) => b.call("GET", "/api/t3/signin?host=studio", { ...who, "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" });
  for (const who of [mac, b.laptop, {}]) {
    const res = await visit(who);
    expect([res.status, await res.text()]).toEqual([403, expect.stringContaining("Start this in Board")]);
  }
  expect(await refusal(await b.send("/api/t3/signin", b.laptop, { host: "studio" }))).toMatchObject({ missing: "device" });
  const { ask } = await refusal(await b.send("/api/t3/signin", mac, { host: "studio" }));
  expect([ask!.what, started]).toEqual(["Letting Board into T3 on “studio”", []]);
  await b.post("allow", b.phone, { id: ask!.id, yes: true });
  const go = (host: string) => b.send("/api/t3/signin", { ...mac, [ASK_HEADER]: ask!.id }, { host });
  expect((await go("laptop")).status).toBe(403);
  expect(await (await go("studio")).json()).toEqual({ url: "https://studio.example.ts.net/oauth/mcp/authorize" });
  expect(((await visit(b.phone)).status)).toBe(302);
  expect(started).toEqual(["studio", "studio"]);
});

test("the state says that something waits, and stops saying it", async () => {
  const b = start();
  const mac = await b.confirm(b.laptop);
  const stamp = async () => ((await (await b.call("GET", "/api/state")).json()) as BoardState).confirm;
  expect(await stamp()).toBeUndefined();
  const { ask } = await refusal(await b.send("/api/always-yes", mac, RULE));
  const first = await stamp();
  expect(first).toBeString();
  await b.send("/api/access/invite", mac);
  expect(await stamp()).not.toBe(first);
  for (const { id } of (await b.get(b.phone)).changes) await b.post("allow", b.phone, { id, yes: false });
  expect([ask!.id.length, await stamp()]).toEqual([16, undefined]);
});
