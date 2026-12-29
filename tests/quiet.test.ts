import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { startBoardServer } from "../src/server";
import { BoardDb } from "../src/server/db";
import { BoardHub } from "../src/server/hub";
import { PushSender } from "../src/server/push";
import { isNight, quietAt } from "../src/server/quiet";
import { alertText, quietText } from "../src/shared/alert";
import { DEVICE_HEADER, type DevicesState } from "../src/shared/devices";
import type { NeedsYouItem, QuietHours, T3NodeSyncPayload } from "../src/shared/types";
import { b64, decrypt, ecdh, text } from "./sealed";
import { from, PHONE, tailnet, yourBrowser } from "./your-devices";

const stops: Array<() => unknown> = [];
afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop();
  setSystemTime();
});

const NEW_YORK: QuietHours = { on: true, from: "00:00", to: "07:00", zone: "America/New_York" };
/** A day in June there, where it is four hours behind UTC. */
const june = (time: string, day = 10) => Date.parse(`2026-06-${String(day).padStart(2, "0")}T${time}:00-04:00`);
const until = async (what: () => unknown) => {
  for (let i = 0; i < 400 && !what(); i++) await Bun.sleep(5);
  if (!what()) throw new Error(`Never happened: ${what}`);
};
const turn = () => new Promise((done) => setImmediate(done));

/** A board whose clock only moves when told to. What it says on the page is in `heard`. */
function board(at: number, { hours = NEW_YORK, db = new BoardDb(":memory:"), push }: { hours?: QuietHours | null; db?: BoardDb; push?: PushSender } = {}) {
  setSystemTime(at);
  const hub = new BoardHub(db, { hubHost: "studio", boardUrl: "http://board.test", push });
  stops.push(() => hub.stop());
  if (hours) hub.setQuietHours(hours);
  const heard: string[] = [];
  hub.subscribe(({ type, data }) => {
    if (type === "needs_you") heard.push((data as NeedsYouItem).message);
    if (type === "quiet_over") heard.push((data as { title: string }).title);
  });
  return {
    hub,
    db,
    heard,
    ask: (message: string, over: object = {}) => hub.createPost({ agent: "ada", repo: "shop", state: "needs-you", message, ...over }).id,
    /** Lets the time pass, as on a computer that is awake. */
    async go(to: number, meanwhile = () => {}) {
      for (let now = Date.now(); now < to; ) {
        now = Math.min(now + 20_000, to);
        setSystemTime(now);
        meanwhile();
        hub.tick();
        await turn();
      }
    },
    /** The same on one that sleeps until then. */
    async sleep(to: number) {
      setSystemTime(to);
      hub.tick();
      await turn();
    },
  };
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);
const during = (hours: Partial<QuietHours>, at: string) => {
  const { now, last } = quietAt({ ...NEW_YORK, ...hours }, Date.parse(at));
  return { now: now && [iso(now.start), iso(now.end)], last: last && [iso(last.start), iso(last.end)] };
};

test("they go by the clock where the human is, wherever Board runs", () => {
  expect(during({}, "2026-06-10T03:59Z").now).toBeNull();
  expect(during({}, "2026-06-10T04:00Z").now).toEqual(["2026-06-10T04:00", "2026-06-10T11:00"]);
  expect(during({}, "2026-06-10T10:59Z").now).toEqual(["2026-06-10T04:00", "2026-06-10T11:00"]);
  expect(during({}, "2026-06-10T11:00Z")).toEqual({ now: null, last: ["2026-06-10T04:00", "2026-06-10T11:00"] });
  // Where it is another day already, and where clocks aren't whole hours apart
  expect(during({ zone: "Pacific/Auckland" }, "2026-06-10T13:00Z").now).toEqual(["2026-06-10T12:00", "2026-06-10T19:00"]);
  expect(during({ zone: "Asia/Kathmandu" }, "2026-06-10T00:00Z").now).toEqual(["2026-06-09T18:15", "2026-06-10T01:15"]);
  expect(during({ on: false }, "2026-06-10T05:00Z")).toEqual({ now: null, last: null });
});

test("they can start on one day and end on the next", () => {
  const evening = { from: "22:30", to: "06:15" };
  const night = ["2026-06-10T02:30", "2026-06-10T10:15"];
  expect(during(evening, "2026-06-10T02:29Z").now).toBeNull();
  expect(during(evening, "2026-06-10T02:30Z").now).toEqual(night);
  expect(during(evening, "2026-06-10T10:14Z").now).toEqual(night);
  expect(during(evening, "2026-06-10T10:15Z")).toEqual({ now: null, last: night });
});

test("they end when the clock says so, also in the nights it is changed", () => {
  // An hour shorter in spring, an hour longer in autumn
  expect(during({}, "2026-03-08T06:00Z").now).toEqual(["2026-03-08T05:00", "2026-03-08T11:00"]);
  expect(during({}, "2026-11-01T06:00Z").now).toEqual(["2026-11-01T04:00", "2026-11-01T12:00"]);
  // 02:30 doesn't exist in spring: they end when the clock jumps over it
  expect(during({ from: "22:00", to: "02:30" }, "2026-03-08T06:59Z").now).toEqual(["2026-03-08T03:00", "2026-03-08T07:00"]);
  expect(during({ from: "22:00", to: "02:30" }, "2026-03-08T07:00Z").now).toBeNull();
  // 01:30 comes twice in autumn: the first one counts, and they don't begin again at the second
  expect(during({ from: "22:00", to: "01:30" }, "2026-11-01T05:29Z").now).toEqual(["2026-11-01T02:00", "2026-11-01T05:30"]);
  expect(during({ from: "22:00", to: "01:30" }, "2026-11-01T06:15Z").now).toBeNull();
  expect(during({ from: "01:30", to: "07:00" }, "2026-11-01T06:15Z").now).toEqual(["2026-11-01T05:30", "2026-11-01T12:00"]);
});

test("nothing is held until somebody turns them on", async () => {
  const b = board(june("02:00"), { hours: null });
  expect(b.hub.settings().quietHours).toEqual({ on: false, from: "00:00", to: "07:00", zone: null });
  b.ask("Ship it?");
  expect(b.heard).toEqual(["Ship it?"]);
});

test("a night: only what is blocked buzzes, and the rest comes once in the morning", async () => {
  const b = board(june("23:00", 9));
  b.ask("Asked in the evening?");
  await b.go(june("00:00"));
  b.ask("One?");
  b.ask("Two?");
  b.ask("Is it down?", { state: "blocked" });
  expect(b.heard).toEqual(["Asked in the evening?", "Is it down?"]);
  // The board has them all at once
  expect(b.hub.getState().needsYou).toHaveLength(4);
  await b.go(june("06:59"));
  expect(b.heard).toHaveLength(2);
  await b.go(june("07:00"));
  expect(b.heard.slice(2)).toEqual(["3 questions from the night"]);
  b.ask("Good morning?");
  await b.go(june("23:59"));
  expect(b.heard.slice(3)).toEqual(["Good morning?"]);
  // The next night is a new one
  await b.go(june("01:00", 11));
  b.ask("Three?");
  b.ask("Four?");
  await b.go(june("08:00", 11));
  expect(b.heard.slice(4)).toEqual(["2 questions from the night"]);
});

test("what was answered, dismissed or closed overnight isn't counted", async () => {
  const b = board(june("01:00"));
  const [answered, dismissed, closed] = ["Answered?", "Dismissed?", "Closed?"].map((m) => b.ask(m)) as [string, string, string];
  b.hub.createReply({ postId: answered, author: "human", message: "Yes", source: "human", resolve: true });
  b.hub.dismissPost(dismissed);
  b.hub.resolvePost(closed, "ada");
  await b.go(june("08:00"));
  expect(b.heard).toEqual([]);

  // One that is left comes as itself, so it can be answered from its notification
  await b.go(june("01:00", 11));
  b.ask("Left?");
  b.hub.dismissPost(b.ask("Not this one?"));
  await b.go(june("08:00", 11));
  expect(b.heard).toEqual(["Left?"]);
});

test("a restart in the night or over its end neither loses the morning's notification nor repeats it", async () => {
  const first = board(june("01:00"));
  first.ask("One?");
  first.ask("Two?");
  first.hub.stop();
  const second = board(june("03:00"), { db: first.db, hours: null });
  second.ask("Three?");
  await second.go(june("04:00"));
  expect(second.heard).toEqual([]);
  second.hub.stop();

  const third = board(june("07:30"), { db: first.db, hours: null });
  // The other computers get a moment to say what was asked there
  third.hub.tick();
  expect(third.heard).toEqual([]);
  await third.go(june("07:32"));
  expect(third.heard).toEqual(["3 questions from the night"]);
  third.hub.stop();

  const fourth = board(june("07:33"), { db: first.db, hours: null });
  await fourth.go(june("07:40"));
  expect(fourth.heard).toEqual([]);
});

test("a computer that sleeps through the end of it tells when it wakes up", async () => {
  const b = board(june("01:00"));
  b.ask("One?");
  b.ask("Two?");
  await b.go(june("02:00"));
  await b.sleep(june("09:12"));
  expect(b.heard).toEqual([]);
  await b.go(june("09:14"));
  expect(b.heard).toEqual(["2 questions from the night"]);
});

/** A computer with T3 threads that each stopped on a question. */
const stopped = (threads: Record<string, number>): T3NodeSyncPayload => ({
  host: "laptop", t3Url: null, relayUrl: null, projects: [], workflowQuestions: [],
  threads: Object.entries(threads).map(([id, asked]) => ({
    id, host: "laptop", t3Url: null, projectId: "p", projectTitle: "docs", title: id, provider: "claude", branch: null, worktreePath: null, isSubagent: false,
    parentThreadId: null, runStatus: "completed", latestMessage: `Shall I go on with ${id}?`, latestMessageId: `m-${id}`, updatedAt: new Date(asked).toISOString(), pullRequests: [], pendingRequests: [],
  })),
});

test("what another computer asked in the night joins in when both wake up, and comes on its own when that is later", async () => {
  const b = board(june("01:00"));
  b.ask("One?");
  b.hub.syncT3Node(stopped({ first: june("00:50") }));
  await b.sleep(june("07:30"));
  // These leave the board after six hours, but not before anybody heard about them
  const sync = () => b.hub.syncT3Node(stopped({ second: june("00:30") }));
  sync();
  expect(b.heard).toEqual([]);
  await b.go(june("07:32"), sync);
  expect(b.heard).toEqual(["2 questions from the night"]);
  b.hub.syncT3Node(stopped({ first: june("00:50"), second: june("00:30"), third: june("03:00") }));
  expect(b.heard.slice(1).sort()).toEqual(["Shall I go on with first?", "Shall I go on with third?"]);
});

test("turning them off or ending them early tells right away", async () => {
  const b = board(june("01:00"));
  b.ask("One?");
  b.ask("Two?");
  await b.go(june("01:10"));
  b.hub.setQuietHours({ ...NEW_YORK, to: "01:05" });
  await turn();
  expect(b.heard).toEqual(["2 questions from your quiet hours"]);
  b.hub.setQuietHours(NEW_YORK);
  b.ask("Three?");
  b.hub.setQuietHours({ ...NEW_YORK, on: false });
  await turn();
  expect(b.heard.slice(1)).toEqual(["Three?"]);
});

test("an older Board on the same database alerts what is held, and a newer one doesn't repeat that", async () => {
  const b = board(june("01:00"));
  const id = `post:${b.ask("One?")}`;
  expect(b.db.wasAlerted(id)).toBe(false);
  // What an older one does with it
  b.db.markAlertNotified(id);
  b.ask("Two?");
  b.db.setSetting("quiet-hours", "nonsense");
  expect(b.hub.settings().quietHours!.on).toBe(false);
  await b.go(june("01:05"));
  expect(b.heard).toEqual(["2 questions from the night"]);
});

test("in quiet hours a browser that says it is yours doesn't buzz, and what you change in one that is does", async () => {
  const d = await devices(() => 201);
  setSystemTime(june("02:00"));
  const net = tailnet();
  const b = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio", maintenance: false, peers: net.peers, push: { allow: () => true } });
  stops.push(() => b.stop());
  b.helper.used = true;
  b.hub.setQuietHours(NEW_YORK);
  for (const { endpoint, p256dh, auth, device } of d.db.listPushSubscriptions()) b.hub.push!.subscribe({ endpoint, keys: { p256dh, auth } }, device);
  const base = `http://127.0.0.1:${b.server.port}`;
  const send = (path: string, body: object, headers: Record<string, string>) =>
    fetch(`${base}${path}`, { method: "POST", headers: { origin: base, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  await fetch(`${base}/api/devices`, { headers: from(b, PHONE) });

  b.hub.createPost({ agent: "ada", repo: "shop", state: "needs-you", message: "Ship it?" });
  const asked = await send("/api/devices/ask", {}, from(b, "100.64.0.2"));
  const { mine } = (await asked.json()) as { mine: { id: string; number: number } };
  await Bun.sleep(100);
  expect(d.got).toEqual([]);
  const known = (await (await fetch(`${base}/api/devices`, { headers: from(b, PHONE) })).json()) as DevicesState;
  expect(known.asks.map((a) => a.id)).toEqual([mine.id]);

  // In the morning the next one does
  await send("/api/devices/cancel", {}, { ...from(b, "100.64.0.2"), [DEVICE_HEADER]: asked.headers.get(DEVICE_HEADER)! });
  setSystemTime(june("12:00"));
  await send("/api/devices/ask", {}, from(b, "100.64.0.2"));
  await until(() => d.got.filter((g) => g.title === "Is this you?").length === 2);

  // What one of their own browsers wants to change does, since they are at it and wait
  setSystemTime(june("02:00"));
  d.got.length = 0;
  const browser = { ...yourBrowser(b), ...from(b, "100.64.0.1") };
  const { ask } = (await (await send("/api/always-yes", { repo: "shop", kind: "merge", on: true }, browser)).json()) as { ask: { id: string } };
  await until(() => d.got.length === 2);
  expect(d.got.map((g) => [g.title, g.item])).toEqual(Array(2).fill(["Allow this?", `confirm:${ask.id}`]));
});

/** Two devices whose push service does what `answer` says. */
async function devices(answer: (device: string) => number | Promise<number>) {
  const keys = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
  const auth = text(crypto.getRandomValues(new Uint8Array(16)));
  const got: Array<{ device: string; ttl: number; title: string; item: string; count: number }> = [];
  const asked: string[] = [];
  const service = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const device = new URL(req.url).pathname.slice(1);
      asked.push(device);
      const message = JSON.parse(await decrypt(new Uint8Array(await req.arrayBuffer()), keys, b64(auth)));
      const status = await answer(device);
      if (status < 300) got.push({ device, ttl: Number(req.headers.get("ttl")), ...message });
      return new Response(null, { status });
    },
  });
  stops.push(() => service.stop(true));
  const db = new BoardDb(":memory:");
  const push = () => new PushSender(db, { allow: (u) => u.port === String(service.port) });
  const p256dh = text(await crypto.subtle.exportKey("raw", keys.publicKey));
  for (const device of ["phone", "tablet"]) {
    push().subscribe({ endpoint: `http://127.0.0.1:${service.port}/${device}`, keys: { p256dh, auth } }, device);
  }
  return { db, push, got, asked, tried: () => db.listPushLogs().length };
}

test("a phone that can't be reached is tried again, and nobody else hears it twice", async () => {
  let phone = 503;
  const d = await devices((device) => (device === "phone" ? phone : 201));
  const first = board(june("01:00"), { db: d.db, push: d.push() });
  const oldest = first.ask("One?");
  first.ask("Two?", { repo: "docs" });
  await first.go(june("07:00"));
  await until(() => d.tried() === 2);
  expect(d.got).toEqual([
    { device: "tablet", ttl: 12 * 3600, title: "2 questions from the night", body: "shop and docs", item: `post:${oldest}`, count: 2 } as any,
  ]);
  await turn();
  await first.go(june("07:01"));
  await until(() => d.tried() === 3);
  expect(first.heard).toEqual(["2 questions from the night"]);
  first.hub.stop();

  // Also after a restart, and with what is still open by then
  phone = 201;
  const second = board(june("07:05"), { db: d.db, hours: null, push: d.push() });
  second.hub.dismissPost(oldest);
  await second.go(june("07:07"));
  await until(() => d.got.length === 2);
  expect(d.got[1]).toMatchObject({ device: "phone", title: "docs: ada", count: 1 });
  await second.go(june("08:00"));
  expect(d.tried()).toBe(4);
  expect(second.heard).toEqual([]);
});

test("a tap opens a question that hasn't had a notification of its own", async () => {
  const d = await devices(() => 201);
  const b = board(june("01:00"), { db: d.db, push: d.push() });
  const down = b.ask("Is it down?", { state: "blocked" });
  await until(() => d.got.length === 2);
  const next = b.ask("One?");
  b.ask("Two?");
  await b.go(june("07:00"));
  await until(() => d.got.length === 4);
  expect(d.got.map((g) => [g.title, g.item])).toEqual([
    ...Array(2).fill(["shop: ada is blocked", `post:${down}`]),
    ...Array(2).fill(["3 questions from the night", `post:${next}`]),
  ]);
});

test("Board stopping while it tells doesn't make it tell those it reached again", async () => {
  let release = (_: number) => {};
  const hangs = new Promise<number>((done) => (release = done));
  const d = await devices((device) => (device === "phone" ? hangs : 201));
  const push = d.push();
  const telling = spyOn(push, "summary");
  const first = board(june("01:00"), { db: d.db, push });
  first.ask("One?");
  first.ask("Two?");
  await first.go(june("07:00"));
  await until(() => d.tried() === 1 && d.asked.length === 2);
  await turn();
  first.hub.stop();
  release(503);
  await telling.mock.results[0]!.value;
  const second = board(june("07:10"), { db: d.db, hours: null, push: d.push() });
  await second.go(june("07:12"));
  await until(() => d.asked.length === 3);
  expect(d.asked.at(-1)).toBe("phone");
  expect(d.got.map((g) => g.device)).toEqual(["tablet"]);
  expect(second.heard).toEqual([]);
});

test("the notification says how many there are and where they are from", () => {
  const from = (...repos: Array<string | null>) => repos.map((repo) => ({ repo }) as NeedsYouItem);
  expect(quietText(from("shop", "docs", "shop"), true)).toEqual({ title: "3 questions from the night", body: "shop and docs" });
  expect(quietText(from("a", "b", "c"), true).body).toBe("a, b and c");
  expect(quietText(from("a", "b", "c", "d", "d", null), false)).toEqual({ title: "6 questions from your quiet hours", body: "d, a, b and 1 more" });
  expect(quietText(from(null, null), true).body).toBe("Tap to answer them.");
  expect(alertText({ kind: "post", repo: "shop", actor: "ada", message: "One?", state: "needs-you", choices: [] } as unknown as NeedsYouItem).title).toBe("shop: ada");
  const night = (from: string, to: string) => isNight({ from, to });
  expect([night("00:00", "07:00"), night("22:00", "06:00"), night("03:00", "09:00")]).toEqual([true, true, true]);
  expect([night("13:00", "15:00"), night("20:00", "23:00"), night("22:00", "02:00")]).toEqual([false, false, false]);
});

test("only the human sets them, and an agent that asks meanwhile is told to go on", async () => {
  const running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio", scopedListeners: [{ name: "team", port: 0, repos: ["shop"], hosts: ["mbp"] }] });
  stops.push(() => running.stop());
  const base = `http://127.0.0.1:${running.server.port}`;
  const send = async (path: string, body: object, headers: Record<string, string> = {}, at = base) => {
    const res = await fetch(`${at}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };
  const now = new Date();
  const at = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString().slice(11, 16);
  const quietHours = { on: true, from: at(-2), to: at(5), zone: "UTC" };
  const scoped = `http://127.0.0.1:${running.scoped[0]!.server.port}`;
  const yours = yourBrowser(running);
  expect((await send("/api/settings", { quietHours })).status).toBe(403);
  // Nor from a browser that isn't theirs, which an agent could be driving
  expect((await send("/api/settings", { quietHours }, { origin: base })).status).toBe(403);
  expect((await send("/api/settings", { quietHours }, { origin: scoped }, scoped)).status).toBe(403);
  for (const wrong of [null, {}, { ...quietHours, on: 1 }, { ...quietHours, to: "7:00" }, { ...quietHours, to: "24:00" }, { ...quietHours, to: quietHours.from }, { ...quietHours, zone: "Nowhere/Land" }, { ...quietHours, zone: undefined }]) {
    expect((await send("/api/settings", { quietHours: wrong }, yours)).status).toBe(400);
  }
  expect(running.hub.settings().quietHours!.on).toBe(false);
  const ask = async (over: object = {}) => (await send("/api/posts", { agent: "shop-agent", repo: "shop", state: "needs-you", message: "Ship it?", choices: ["Ship it", "Hold"], recommended: "Ship it", ...over })).json.hints as string[] | undefined;
  const quiet = /^The human has quiet hours and hears about this in 5h\. Go on with other work until then\.$/;
  expect((await ask())?.some((h) => quiet.test(h)) ?? false).toBe(false);

  const set = await send("/api/settings", { quietHours: { ...quietHours, more: "nothing" } }, yours);
  expect(set.json).toMatchObject({ agentsWake: true, whenBusy: "wait", quietHours });
  expect(Object.keys(set.json.quietHours).sort()).toEqual(Object.keys(quietHours).sort());
  expect((await ask())![0]).toMatch(quiet);
  expect((await ask({ state: "blocked" }))!.join(" ")).not.toContain("quiet hours");
  expect((await ask({ state: "done", message: "Shipped." }))?.join(" ") ?? "").not.toContain("quiet hours");

  const tool = async (name: string, args: object) =>
    (await send("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json.result.content[0].text as string;
  const asked = await tool("board_ask", { agent: "shop-agent", repo: "shop", question: "Ship it?", choices: ["Ship it", "Hold"], recommended: "Ship it" });
  expect(asked).toContain("hears about this in 5h. Go on with other work until then.");
  expect(asked).not.toContain("was alerted");
  expect(asked).toContain("Look for it after that: board_reply(");
  const postId = /(\S+) on http/.exec(asked)![1]!;
  expect(await tool("board_reply", { post_id: postId })).toContain("No reply yet. The human has quiet hours and hears about this in 5h.");
  expect(await tool("board_ask", { agent: "shop-agent", repo: "shop", question: "The site is down. Restart it?", choices: ["Restart it", "Leave it"], urgent: true })).toContain("The human was alerted.");
});

test("agents read when to ask, how to ask for several things, and what to do without access", async () => {
  const running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  stops.push(() => running.stop());
  const base = `http://127.0.0.1:${running.server.port}`;
  const rpc = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
  const instructions = ((await rpc.json()) as any).result.instructions as string;
  const guide = await (await fetch(`${base}/llms.txt`)).text();
  for (const text of [instructions, guide]) {
    expect(text).toContain("What they leave out is a no for now.");
    expect(text).toMatch(/costs money, or touches a client's work, sign-in or a database gets a card of its own/);
    expect(text).toMatch(/first try the other tools you (may already|are already allowed to) use/i);
    expect(text).toMatch(/Never type a password, approve a sign-in for (them|the human), work around a refusal or give yourself more access\./);
    expect(text).toContain("breaks or is lost unless they act");
  }
  // Every agent reads these each time it starts
  expect(instructions.length).toBeLessThan(3300);
});
