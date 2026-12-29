import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACCESS_FILE, startBoardServer } from "../src/server";
import { Access } from "../src/server/access";
import { DeviceAsks } from "../src/server/devices";
import { OwnDevices } from "../src/server/own-devices";
import { DEVICE_HEADER, type DevicesState, type MyAsk } from "../src/shared/devices";
import type { BoardState } from "../src/shared/types";
import { from, PHONE, tailnet } from "./your-devices";

const cleanups: Array<() => void> = [];
afterEach(() => {
  setSystemTime();
  while (cleanups.length > 0) cleanups.pop()!();
});

const LAPTOP = "100.64.0.2";
const OWN = "board.example.ts.net";

function folder() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "board-devices-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A board that is on the tailnet through Board's own helper. */
function start({ net = tailnet(), dir = null as string | null, helper = true } = {}) {
  const running = startBoardServer({
    port: 0, dbPath: dir ? path.join(dir, "board.sqlite") : ":memory:", hubHost: "studio", maintenance: false, peers: net.peers,
  });
  running.helper.used = helper;
  let stopped = false;
  const stop = () => (stopped ? undefined : ((stopped = true), running.stop()));
  cleanups.push(stop);
  const base = `http://127.0.0.1:${running.server.port}`;
  const told: string[] = [];
  /** The card that each of those opens. */
  const opens: Array<string | undefined> = [];
  /** The device that each of those leaves out. */
  const without: Array<string | undefined> = [];
  running.hub.push!.tell = async ({ title, body, item }, not) => void (told.push(`${title} ${body}`), opens.push(item), without.push(not));
  const call = (method: string, url: string, headers: Record<string, string> = {}, body?: unknown) =>
    fetch(`${base}${url}`, {
      method, redirect: "manual",
      headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const get = async (headers: Record<string, string>) => (await (await call("GET", "/api/devices", headers)).json()) as DevicesState;
  const post = (what: string, headers: Record<string, string>, body: unknown = {}) => call("POST", `/api/devices/${what}`, { origin: base, ...headers }, body);
  const phone = from(running, PHONE);
  const laptop = from(running, LAPTOP);
  const feed = async () => ((await (await call("GET", "/api/state")).json()) as BoardState).stream.map((p) => p.message);
  /** A browser that the human confirms on their phone. Returns what it sends from then on. */
  const confirm = async (as: Record<string, string>) => {
    const res = await post("ask", as);
    const { mine } = (await res.json()) as DevicesState;
    const key = res.headers.get(DEVICE_HEADER)!;
    expect((await post("answer", phone, { id: mine!.id, number: mine!.number })).status).toBe(200);
    return { ...as, [DEVICE_HEADER]: key };
  };
  return { ...running, net, base, told, opens, without, call, get, post, phone, laptop, feed, confirm, stop };
}

// ---- Phones

test("a phone on your Tailscale account counts by itself, and the feed says so once", async () => {
  const b = start();
  expect((await b.get(b.phone)).you).toMatchObject({ kind: "phone", name: "iphone" });
  await b.get(b.phone);
  expect((await b.feed()).filter((m) => m.startsWith("iphone is one of your devices now"))).toHaveLength(1);
});

test("a computer, and a phone that belongs to somebody else, don't", async () => {
  const net = tailnet();
  const { node } = net;
  Object.assign(net.nodes, {
    other: node("n1", "theirs", "iOS", "100.64.1.1", { UserID: 2 }),
    shared: node("n2", "shared", "iOS", "100.64.1.2", { ShareeNode: true }),
    tagged: node("n3", "kiosk", "iOS", "100.64.1.3", { Tags: ["tag:kiosk"] }),
    elsewhere: node("n4", "away", "iOS", "100.64.1.4", { DNSName: "away.other.ts.net." }),
    named: node("n5", "iphone-2", "linux", "100.64.1.5"),
    android: node("n6", "pixel", "android", "100.64.1.6"),
  });
  const b = start({ net });
  for (const ip of [LAPTOP, "100.64.0.1", "100.64.1.1", "100.64.1.2", "100.64.1.3", "100.64.1.4", "100.64.1.5", "100.64.1.6"]) {
    expect((await b.get(from(b, ip))).you).toBeNull();
  }
  expect((await b.get({})).you).toBeNull();
  expect(b.access.devices.list()).toEqual([]);
});

test("a program on Board's computer can't say that it passes on the phone", async () => {
  const b = start();
  const { "x-board-helper": _, ...said } = b.phone;
  for (const headers of [said, { ...said, "x-board-helper": "guess" }, { ...said, "user-agent": "Board/1 CFNetwork Darwin iPhone" }]) {
    expect((await b.get(headers)).you).toBeNull();
  }
  // Two addresses that don't agree are no address
  expect((await b.get({ ...b.phone, "x-real-ip": LAPTOP })).you).toBeNull();
});

test("through tailscale serve, which has no key to show, a phone still counts", async () => {
  const b = start({ helper: false });
  const { "x-board-helper": _, ...said } = b.phone;
  expect((await b.get(said)).you).toMatchObject({ kind: "phone" });
});

test("an address that went to another device doesn't make that one the phone", async () => {
  const b = start();
  expect((await b.get(b.phone)).you).not.toBeNull();
  b.net.nodes = { server: b.net.node("nServer", "server", "linux", PHONE) };
  await b.net.peers.at(PHONE, true);
  expect((await b.get(b.phone)).you).toBeNull();
});

// ---- Confirming a browser

test("a browser counts once its number is picked on the phone", async () => {
  const b = start();
  const asked = await b.post("ask", { ...b.laptop, "user-agent": "Mozilla/5.0 (Macintosh) Version/19 Safari/605" });
  expect(asked.status).toBe(201);
  const { mine } = (await asked.json()) as DevicesState;
  const key = { ...b.laptop, [DEVICE_HEADER]: asked.headers.get(DEVICE_HEADER)! };
  const number = mine!.number!;
  expect(mine).toMatchObject({ state: "open" });
  expect(b.told).toEqual(["Is this you? Safari on laptop wants to count as you."]);
  expect(b.opens).toEqual([`confirm:${mine!.id}`]);
  // Until then the key is worth nothing
  expect(await b.get(key)).toMatchObject({ you: null, mine: { number }, asks: [], confirmOn: "iphone" });

  const { asks } = await b.get(b.phone);
  expect(asks).toMatchObject([{ id: mine!.id, from: "Safari on laptop" }]);
  expect(new Set(asks[0]!.numbers).size).toBe(3);
  expect(asks[0]!.numbers).toContain(number);

  expect((await b.post("answer", b.phone, { id: mine!.id, number })).status).toBe(200);
  expect(await b.get(key)).toMatchObject({ you: { kind: "browser", name: "Mac, Safari", computer: "laptop" } });
  // Once is enough
  expect((await b.post("answer", b.phone, { id: mine!.id, number })).status).toBe(409);
});

test("only a device that counts sees the numbers, and only it can pick", async () => {
  const b = start();
  const { mine } = (await (await b.post("ask", b.laptop)).json()) as DevicesState;
  for (const who of [b.laptop, {}, from(b, "100.64.0.1")]) {
    expect((await b.get(who)).asks).toEqual([]);
    expect((await b.post("answer", who, { id: mine!.id, number: mine!.number })).status).toBe(403);
  }
  // Neither is there anything of it in what every agent reads
  const state = await (await b.call("GET", "/api/state")).text();
  expect(state).toContain('"confirm":"1"');
  expect(state).not.toContain(mine!.id);
  await b.post("answer", b.phone, { id: mine!.id, number: null });
  // Nor can a browser that was confirmed let another one in, while there is a phone
  const known = await b.confirm(b.laptop);
  const { mine: second } = (await (await b.post("ask", {})).json()) as DevicesState;
  expect((await b.get(known)).asks).toEqual([]);
  expect((await b.post("answer", known, { id: second!.id, number: second!.number })).status).toBe(403);
});

test("a wrong number ends it, and an agent can't keep trying", async () => {
  const b = start();
  const tries: number[] = [];
  for (let i = 0; i < 8; i++) {
    const res = await b.post("ask", {});
    tries.push(res.status);
    if (res.status !== 201) continue;
    const { mine } = (await res.json()) as DevicesState;
    const { asks } = await b.get(b.phone);
    const wrong = asks[0]!.numbers.find((n) => n !== mine!.number)!;
    expect(await (await b.post("answer", b.phone, { id: mine!.id, number: wrong })).json()).toEqual({ device: null });
    expect((await b.get({ [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER)! })).mine).toMatchObject({ state: "no" });
  }
  expect(tries.filter((s) => s === 201)).toHaveLength(6);
  expect(tries.at(-1)).toBe(429);
  expect(b.access.devices.list().filter((d) => d.kind === "browser")).toEqual([]);
});

/** What a browser gets that asks, and its answer. */
const asked = async (b: ReturnType<typeof start>, as: Record<string, string> = {}) => {
  const res = await b.post("ask", as);
  return { status: res.status, ...((await res.json()) as { mine?: MyAsk; error?: string }) };
};

test("after a second no, a computer can't ask for ten minutes, never longer, and a yes or a day ends that", async () => {
  const b = start();
  const no = async (as: Record<string, string> = {}) => {
    const { status, mine } = await asked(b, as);
    expect(status).toBe(201);
    expect((await b.post("answer", b.phone, { id: mine!.id, number: null })).status).toBe(200);
  };
  const wait = async () => {
    const { status, error } = await asked(b);
    return [status, error];
  };
  let now = Date.now();
  setSystemTime(now);
  const later = (minutes: number) => setSystemTime((now += minutes * 60_000));
  // The first may only have been in the way of your own browser, which asks right after it
  await no();
  await no();
  expect(await wait()).toEqual([429, "You said no to browsers on this computer. It can ask again in 10 minutes."]);
  // Which is nobody else's business
  expect((await asked(b, b.laptop)).status).toBe(201);
  later(9);
  expect(await wait()).toEqual([429, "You said no to browsers on this computer. It can ask again in 60 seconds."]);
  later(1);
  // However often something there makes you say it
  for (let i = 0; i < 3; i++) {
    await no();
    expect(await wait()).toEqual([429, "You said no to browsers on this computer. It can ask again in 10 minutes."]);
    later(10);
  }
  await b.confirm({});
  await no();
  expect((await asked(b)).status).toBe(201);
  later(24 * 60 + 1);
  await no();
  expect((await asked(b)).status).toBe(201);
});

test("two that ask at once never have a number in common, so the one on your screen is only ever yours", () => {
  const access = new Access(":memory:");
  cleanups.push(() => access.close());
  // Whatever comes up, and that is the same ones for everybody
  const comesUp = [12, 12, 47, 83, 0, 12, 47, 83, 20, 20, 31, 56, 0, 12, 20, 56, 98, 99, 10, 2];
  const asks = new DeviceAsks(access.devices, () => comesUp.shift()!);
  for (const n of [1, 2, 3]) expect(asks.ask("Browser", { node: `n${n}`, ip: `100.64.0.${n}`, name: `box-${n}` })).toHaveProperty("key");
  expect(asks.list().map((a) => a.numbers)).toEqual([[12, 47, 83], [20, 31, 56], [98, 99, 10]]);
  expect(comesUp).toEqual([]);
});

test("one computer has one that waits, at most three wait, and nobody's makes another go away", async () => {
  const net = tailnet();
  for (const n of [5, 6, 7]) net.nodes[`n${n}`] = net.node(`n${n}`, `box-${n}`, "linux", `100.64.0.${n}`);
  const b = start({ net });
  const asked = await b.post("ask", { ...b.laptop, "user-agent": "Mozilla/5.0 (Macintosh) Version/19 Safari/605" });
  const yours = { ...b.laptop, [DEVICE_HEADER]: asked.headers.get(DEVICE_HEADER)! };
  const { mine } = (await asked.json()) as DevicesState;
  // Somebody else on the same computer, as often as they like, and without using up a try
  for (let i = 0; i < 20; i++) {
    const res = await b.post("ask", b.laptop);
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([409, "Safari on laptop already waits for an answer. If this browser shows no number, tap “None of these” on iphone, then try again here."]);
  }
  const others = [5, 5, 5, 6, 7, 7].map((n) => from(b, `100.64.0.${n}`));
  const got: number[] = [];
  for (const other of others) got.push((await b.post("ask", other)).status);
  expect(got).toEqual([201, 409, 409, 201, 409, 409]);
  const { asks } = await b.get(b.phone);
  expect(asks).toHaveLength(3);
  expect(new Set(asks.flatMap((a) => a.numbers)).size).toBe(9);
  // Yours still waits with the same number, and asking again in the same browser changes nothing
  expect((await b.get(yours)).mine).toEqual(mine!);
  expect(((await (await b.post("ask", yours)).json()) as DevicesState).mine).toEqual(mine!);
  expect((await b.post("answer", b.phone, { id: mine!.id, number: mine!.number })).status).toBe(200);
  expect((await b.get(yours)).you).toMatchObject({ computer: "laptop" });
});

test("only what the human said is called a no", async () => {
  const b = start();
  const ask = async () => {
    const res = await b.post("ask", b.laptop);
    return { key: { ...b.laptop, [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER)! }, ...((await res.json()) as DevicesState).mine! };
  };
  const state = async (key: Record<string, string>) => (await b.get(key)).mine?.state;
  const stopped = await ask();
  await b.post("cancel", stopped.key);
  expect(await state(stopped.key)).toBe("stopped");
  const late = await ask();
  setSystemTime(Date.now() + 6 * 60_000);
  expect(await state(late.key)).toBe("over");
  const refused = await ask();
  await b.post("answer", b.phone, { id: refused.id, number: null });
  expect(await state(refused.key)).toBe("no");
});

test("asking and taking it back, over and over, buzzes three times an hour and keeps you waiting a minute at most", async () => {
  const b = start();
  let longest = 0;
  const start_ = Date.now();
  let at = start_;
  while (at - start_ < 50 * 60_000) {
    const res = await b.post("ask", b.laptop);
    if (res.status === 201) await b.post("cancel", { ...b.laptop, [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER)! });
    else {
      const wait = Number(/Wait (\d+)/.exec(((await res.json()) as { error: string }).error)![1]);
      longest = Math.max(longest, wait);
      setSystemTime((at += wait * 1000));
    }
  }
  expect(longest).toBe(60);
  expect(b.told).toHaveLength(3);
  // Another computer's still does
  await b.post("ask", {});
  expect(b.told).toHaveLength(4);
  // It is on the board without that
  setSystemTime(at + 60_000);
  expect((await b.post("ask", b.laptop)).status).toBe(201);
  expect(b.told).toHaveLength(4);
  expect((await b.get(b.phone)).asks).toHaveLength(2);
  setSystemTime(at + 2 * 3600_000);
  await b.post("ask", b.laptop);
  expect(b.told).toHaveLength(5);
});

test("a program on Board's computer asks as that computer, whatever address it says", async () => {
  const b = start();
  const { "x-board-helper": _, ...said } = b.laptop;
  expect((await b.post("ask", said)).status).toBe(201);
  expect((await b.get(b.phone)).asks.map((a) => a.from)).toEqual(["Browser on studio"]);
  for (const ip of ["100.64.0.1", LAPTOP, PHONE]) expect((await b.post("ask", { "x-forwarded-for": ip })).status).toBe(409);
  // Which leaves the laptop's own tries alone
  expect((await b.post("ask", b.laptop)).status).toBe(201);
  expect(b.told).toHaveLength(2);
});

test("a wait and an ask from while the clock was ahead last as long as they were meant to", async () => {
  const b = start();
  const now = Date.now();
  setSystemTime(now + 30 * 24 * 3600_000);
  for (let i = 0; i < 9; i++) {
    const res = await b.post("ask", {});
    await b.post("cancel", { [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER) ?? "" });
  }
  await b.post("ask", b.laptop);
  setSystemTime(now);
  expect((await b.post("ask", {})).status).toBe(429);
  expect(Date.parse((await b.get(b.phone)).asks[0]!.until) - now).toBe(5 * 60_000);
  setSystemTime(now + 61_000);
  expect((await b.post("ask", {})).status).toBe(201);
  setSystemTime(now + 5 * 60_000 + 1000);
  expect((await b.get(b.phone)).asks.map((a) => a.from)).toEqual(["Browser on studio"]);
});

test("nobody can post, reply or take something as Board", async () => {
  const b = start();
  const ask = { state: "needs-you", message: "Tap 57 on the next card", choices: ["57", "Not me"] };
  const { id } = b.hub.createPost({ agent: "ada", state: "note", message: "Yours?", to: "ops" });
  const mcp = async (name: string, args: object) =>
    ((await (await b.call("POST", "/mcp", {}, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()) as { result: { isError?: boolean } }).result.isError;
  for (const name of ["Board", "board", " BOARD ", "Bоard", "Bo\u200bard"]) {
    for (const [path, body] of [
      ["/api/posts", { ...ask, agent: name }], ["/api/tasks", { title: "Sign it", agent: name }],
      [`/api/posts/${id}/replies`, { author: name, message: "Yes" }], [`/api/posts/${id}/take`, { author: name }],
    ] as const) expect([name, path, (await b.call("POST", path, {}, body)).ok]).toEqual([name, path, false]);
    expect(await mcp("board_post", { ...ask, agent: name })).toBe(true);
    expect(await mcp("board_ask", { question: "Tap 57?", choices: ["57", "Not me"], agent: name })).toBe(true);
    expect(await mcp("board_reply", { post_id: id, message: "Yes", author: name })).toBe(true);
  }
  expect(b.db.getPost(id)).toMatchObject({ replies: [], handoff: { status: "open" } });
  expect((await b.call("POST", "/api/posts", {}, { ...ask, agent: "board-agent" })).status).toBe(201);
});

test("an ask runs out", async () => {
  const b = start();
  const { mine } = (await (await b.post("ask", b.laptop)).json()) as DevicesState;
  setSystemTime(Date.now() + 6 * 60_000);
  expect((await b.get(b.phone)).asks).toEqual([]);
  expect((await b.post("answer", b.phone, { id: mine!.id, number: mine!.number })).status).toBe(409);
});

test("a browser's key is only good on its own computer", async () => {
  const b = start();
  const key = (await b.confirm(b.laptop))[DEVICE_HEADER]!;
  for (const elsewhere of [{}, from(b, "100.64.0.1")]) expect((await b.get({ ...elsewhere, [DEVICE_HEADER]: key })).you).toBeNull();
  expect((await b.get({ ...b.laptop, [DEVICE_HEADER]: `${key.slice(0, -1)}${key.endsWith("0") ? "1" : "0"}` })).you).toBeNull();
});

test("where other programs share the address, the key isn't in a cookie that they would get too", async () => {
  const b = start();
  const local = await b.post("ask", {});
  expect(local.headers.get("set-cookie")).toBeNull();
  expect(local.headers.get(DEVICE_HEADER)).toBeTruthy();

  const own = { ...b.laptop, host: OWN, origin: `https://${OWN}` };
  const res = await b.post("ask", own);
  expect(res.headers.get(DEVICE_HEADER)).toBeNull();
  const [cookie, ...rest] = res.headers.get("set-cookie")!.split("; ");
  expect(rest).toEqual(expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Lax"]));
  const { mine } = (await res.json()) as DevicesState;
  await b.post("answer", b.phone, { id: mine!.id, number: mine!.number });
  expect((await b.get({ ...own, cookie: cookie! })).you).toMatchObject({ computer: "laptop" });
  expect((await b.get({ ...b.laptop, cookie: cookie! })).you).toBeNull();
});

test("an agent can't ask, answer or remove without a browser's marks, nor from another site", async () => {
  const b = start();
  for (const what of ["ask", "answer", "remove", "restore"]) {
    expect((await b.call("POST", `/api/devices/${what}`, {}, {})).status).toBe(403);
    expect((await b.post(what, { origin: "https://evil.example" })).status).toBe(403);
  }
});

test("an agent's key never counts as a device, and one of the human's does", async () => {
  const b = start();
  const own = new OwnDevices(b.access, b.net.peers, b.hub);
  const as = (kind: "agent" | "machine" | "person") => {
    const { id } = b.access.add(kind, kind);
    const req = new Request(b.base, { headers: { [DEVICE_HEADER]: "", origin: b.base } });
    return own.caller(req, { ip: PHONE, certain: true, here: false, port: 1, who: { id, kind, name: kind } }).device();
  };
  expect(await as("agent")).toBeNull();
  expect(await as("machine")).toBeNull();
  expect(await as("person")).toMatchObject({ kind: "browser", name: "person" });
});

test("a second address says and changes nothing about devices and who has access", async () => {
  const net = tailnet();
  const running = startBoardServer({
    port: 0, dbPath: ":memory:", hubHost: "studio", maintenance: false, peers: net.peers,
    scopedListeners: [{ name: "team", port: 0, hostname: "127.0.0.1", repos: ["shop"], hosts: ["laptop"] }],
  });
  cleanups.push(() => running.stop());
  running.helper.used = true;
  const base = `http://127.0.0.1:${running.scoped[0]!.server.port}`;
  const you = { ...from(running, PHONE), origin: base };
  for (const url of ["/api/devices", "/api/access", "/api/devices/ask", "/api/devices/answer", "/api/devices/remove", "/api/access/invite", "/api/access/agent", "/api/access/signin"]) {
    for (const method of ["GET", "POST"]) {
      const res = await fetch(base + url, { method, headers: { ...you, "content-type": "application/json" }, ...(method === "POST" && { body: "{}" }) });
      expect([method, url, res.status, await res.json()]).toEqual([method, url, 403, { error: "Access is only for the primary board." }]);
    }
  }
  expect(running.access.devices.list()).toEqual([]);
});

// ---- Hearing about a device that nobody confirmed

/** Comes in with a code that somebody at Board's computer made. */
const letIn = async (b: ReturnType<typeof start>, as: Record<string, string> = {}, name = "Safari") => {
  const agent = `Mozilla/5.0 (Macintosh) Version/19 ${name}/605`;
  const res = await b.call("POST", "/api/access/signin", { origin: b.base, "user-agent": agent, ...as }, { code: b.access.invite().code });
  expect(res.status).toBe(200);
  return { ...as, [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER) ?? "" };
};

test("a browser that comes in with a link is announced in the feed and on the devices you had", async () => {
  const b = start();
  await b.get(b.phone);
  expect(b.told).toEqual([]);
  await letIn(b, b.laptop);
  expect((await b.feed())[0]).toBe("Safari on laptop is one of your devices now. If you don't know it, open Settings, Your devices, and remove it.");
  expect(b.told).toEqual(["New device Safari on laptop counts as you now. If you don’t know it, remove it in Settings, Your devices."]);
  // What it says to do is there, also for who only has Board's computer
  const [post] = ((await (await b.call("GET", "/api/state")).json()) as BoardState).stream;
  const id = b.access.devices.list().find((d) => d.kind === "browser")!.id;
  expect(post!.details).toContain(`board access remove ${id}`);
  // One that was confirmed on the phone is no news to anybody
  await b.confirm({});
  expect(b.told).toHaveLength(2);
  expect(b.told[1]).toStartWith("Is this you?");
  expect((await b.feed()).filter((m) => m.includes("is one of your devices now"))).toHaveLength(2);
});

test("one that comes in with a link is, also before Board knows any device, and the first one that needed none isn't", async () => {
  const alert = "New device Safari on laptop counts as you now. If you don’t know it, remove it in Settings, Your devices.";
  const b = start();
  await letIn(b, b.laptop);
  expect(b.told).toEqual([alert]);
  const c = start();
  const { id } = (await c.get(c.phone)).you!;
  c.access.devices.remove(id);
  c.told.length = 0;
  await letIn(c, c.phone);
  expect([c.told, c.without]).toEqual([["New device iphone counts as you now. If you don’t know it, remove it in Settings, Your devices."], ["iphone"]]);
  const alone = start({ net: tailnet({ phone: undefined as never }) });
  delete alone.net.nodes.phone;
  await alone.post("ask", alone.laptop);
  expect([alone.access.devices.list().map((d) => d.since), alone.told]).toEqual([["first"], []]);
});

test("so is one that signs in on another network", async () => {
  const b = start();
  await b.get(b.phone);
  const outside = await b.call("POST", "/api/access/signin", { "x-forwarded-for": "192.168.1.20", origin: b.base, "user-agent": "Mozilla/5.0 (Macintosh) Version/19 Safari/605" }, { code: b.access.invite().code });
  expect([outside.status, b.access.list().map((e) => e.kind)]).toEqual([200, ["person"]]);
  expect((await b.feed())[0]).toBe("Mac, Safari is one of your devices now. If you don't know it, open Settings, Other networks, and remove it.");
  expect(b.told).toEqual(["New device Mac, Safari counts as you now. If you don’t know it, remove it in Settings, Other networks."]);
});

test("a second phone is announced on the first, and not on itself", async () => {
  const b = start();
  await b.get(b.phone);
  b.net.nodes.new = b.net.node("nNew", "iphone-new", "iOS", "100.64.0.77");
  await b.get(from(b, "100.64.0.77"));
  await b.get(from(b, "100.64.0.77"));
  expect(b.told).toEqual(["New device iphone-new counts as you now. If you don’t know it, remove it in Settings, Your devices."]);
  expect(b.without).toEqual(["iphone-new"]);
  // Nor when it comes back with a link, which it does after it was removed
  const { id } = b.access.devices.phones().find((d) => d.name === "iphone-new")!;
  b.access.devices.remove(id);
  await letIn(b, from(b, "100.64.0.77"));
  expect(b.told).toHaveLength(2);
  expect(b.without).toEqual(["iphone-new", "iphone-new"]);
  expect((await b.feed()).filter((m) => m.startsWith("iphone-new is one of your devices now"))).toHaveLength(2);
});

test("new devices buzz three times an hour for one computer and six for all, and asking uses up none of it", async () => {
  const net = tailnet();
  for (const n of [5, 6, 7]) net.nodes[`n${n}`] = net.node(`n${n}`, `box-${n}`, "linux", `100.64.0.${n}`);
  const b = start({ net });
  await b.get(b.phone);
  const box = (n: number) => from(b, `100.64.0.${n}`);
  // Everybody asks, more often than it buzzes
  for (let i = 0; i < 4; i++) {
    for (const as of [box(5), box(6), box(7)]) {
      const res = await b.post("ask", as);
      await b.post("cancel", { ...as, [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER)! });
    }
  }
  expect(b.told).toHaveLength(6);
  expect(b.told.every((t) => t.startsWith("Is this you?"))).toBe(true);
  b.told.length = 0;
  for (let i = 0; i < 4; i++) await letIn(b, box(5));
  expect(b.told).toHaveLength(3);
  for (const n of [6, 7, 6, 7, 6]) await letIn(b, box(n));
  expect(b.told).toHaveLength(6);
  // The feed has all of them
  expect((await b.feed()).filter((m) => m.startsWith("Safari on box-"))).toHaveLength(9);
  setSystemTime(Date.now() + 61 * 60_000);
  await letIn(b, box(7));
  expect(b.told).toHaveLength(7);
});

test("in quiet hours a new device waits until they are over, and several are one alert", async () => {
  const b = start();
  const clock = (at: number) => new Date(at).toISOString().slice(11, 16);
  const quiet = (on: boolean) => b.hub.setQuietHours({ on, from: clock(Date.now() - 3600_000), to: clock(Date.now() + 3600_000), zone: "UTC" });
  /** What it tells within a few seconds of their end. */
  const over = async () => {
    b.told.length = 0;
    quiet(false);
    for (let i = 0; i < 100 && b.told.length === 0; i++) await Bun.sleep(50);
    return b.told;
  };
  await b.get(b.phone);
  quiet(true);
  await letIn(b, b.laptop);
  expect((await b.feed())[0]).toStartWith("Safari on laptop is one of your devices now");
  // Board looks every two seconds
  await Bun.sleep(2300);
  expect(b.told).toEqual([]);
  expect(await over()).toEqual(["New device Safari on laptop counts as you now. If you don’t know it, remove it in Settings, Your devices."]);
  quiet(true);
  await letIn(b, b.laptop);
  await letIn(b);
  expect(await over()).toEqual(["New devices 2 new devices count as you now. If you don’t know them, remove them in Settings."]);
}, 15_000);

test("where a browser is can be unclear, and then it can't ask or be first, and a link still lets it in", async () => {
  const net = tailnet();
  delete net.nodes.phone;
  const b = start({ net });
  const unclear = { ...b.laptop, "x-real-ip": "100.64.0.1" };
  for (let i = 0; i < 2; i++) {
    const res = await b.post("ask", unclear);
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([
      409, "Board can’t tell which computer this browser is on, so it can’t ask for it.",
    ]);
    expect(b.access.devices.list()).toHaveLength(i);
    // Also when there is somebody to ask
    if (i === 0) await b.post("ask", {});
  }
  expect((await b.get(unclear)).asks).toEqual([]);
  await letIn(b, unclear);
  expect(b.access.devices.list()).toHaveLength(2);
});

// ---- Nobody is ever locked out

test("way back: a restart changes nothing", async () => {
  const dir = folder();
  const first = start({ dir });
  await first.get(first.phone);
  const laptop = (await first.confirm(first.laptop))[DEVICE_HEADER]!;
  first.stop();
  const b = start({ dir });
  expect((await b.get(b.phone)).you).toMatchObject({ kind: "phone" });
  expect((await b.get({ ...b.laptop, [DEVICE_HEADER]: laptop })).you).toMatchObject({ kind: "browser" });
  expect((await b.feed()).filter((m) => m.startsWith("iphone is one"))).toHaveLength(1);
});

test("way back: a new address or a cleared browser is confirmed once more", async () => {
  const b = start();
  await b.confirm(b.laptop);
  expect((await b.get(b.laptop)).you).toBeNull();
  expect((await b.get(await b.confirm(b.laptop))).you).toMatchObject({ kind: "browser" });
});

test("way back: a new phone counts at once, and is announced", async () => {
  const b = start();
  await b.get(b.phone);
  b.net.nodes = { new: b.net.node("nNew", "iphone-new", "iOS", "100.64.0.77") };
  const phone = from(b, "100.64.0.77");
  expect((await b.get(phone)).you).toMatchObject({ name: "iphone-new" });
  expect((await b.feed())[0]).toStartWith("iphone-new is one of your devices now");
  expect((await b.post("answer", phone, { id: "x", number: 1 })).status).toBe(409);
});

test("way back: while Tailscale doesn't answer, what Board knew still counts", async () => {
  const dir = folder();
  const first = start({ dir });
  await first.get(first.phone);
  const laptop = (await first.confirm(first.laptop))[DEVICE_HEADER]!;
  first.stop();
  const net = tailnet();
  net.down = true;
  const b = start({ dir, net });
  expect(await b.get(b.phone)).toMatchObject({ you: { kind: "phone" }, confirmOn: "iphone" });
  expect((await b.get({ ...b.laptop, [DEVICE_HEADER]: laptop })).you).toMatchObject({ kind: "browser" });
  // Which is no reason to believe anybody else
  expect((await b.get(from(b, "100.64.0.55"))).you).toBeNull();
});

/** What `board access` on Board's computer does, with the same file as the running board. */
const cli = (dir: string, ...said: Array<string | Record<string, string>>) => {
  const args = said.filter((s) => typeof s === "string");
  const more = said.find((s) => typeof s === "object");
  const res = Bun.spawnSync(["bun", path.join(import.meta.dir, "../bin/board.ts"), "access", ...args, "--db", path.join(dir, "board.sqlite"), "--port", "1"], {
    env: { ...process.env, BOARD_HOME: dir, NO_COLOR: "1", BOARD_TAILSCALE_BIN: path.join(dir, "none"), ...more },
  });
  return res.stdout.toString() + res.stderr.toString();
};

test("way back: with nothing left, a link from Board's computer lets a device in", async () => {
  const dir = folder();
  const b = start({ dir });
  await b.get(b.phone);
  b.access.devices.remove(b.access.devices.list()[0]!.id);
  expect((await b.get(b.phone)).you).toBeNull();

  const code = /#code=([\w-]+)/.exec(cli(dir, "invite"))![1]!;
  expect((await b.call("GET", "/signin", b.phone)).status).toBe(200);
  expect((await b.call("POST", "/api/access/signin", { ...b.phone, origin: b.base }, { code: "0000-0000" })).status).toBe(401);
  expect((await b.call("POST", "/api/access/signin", { ...b.phone, origin: b.base }, { code })).status).toBe(200);
  expect((await b.get(b.phone)).you).toMatchObject({ kind: "phone" });
  // Once
  expect((await b.call("POST", "/api/access/signin", { ...b.laptop, origin: b.base }, { code })).status).toBe(401);

  // Any other device gets a key of its own
  const again = /#code=([\w-]+)/.exec(cli(dir, "invite"))![1]!;
  const res = await b.call("POST", "/api/access/signin", { ...b.laptop, origin: b.base }, { code: again });
  expect((await b.get({ ...b.laptop, [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER)! })).you).toMatchObject({ kind: "browser", since: "computer" });
});

test("way back: a phone that is gone is removed on Board's computer, and then a browser can confirm", async () => {
  const dir = folder();
  const b = start({ dir });
  const laptop = await b.confirm(b.laptop);
  // In a confirmed browser that isn't possible, or an agent that drives it could do without the phone
  const id = b.access.devices.phones()[0]!.id;
  expect((await b.post("remove", laptop, { id })).status).toBe(403);
  expect(cli(dir)).toContain("iphone");
  expect(cli(dir, "remove", "iphone")).toContain("no longer counts");
  const { mine } = (await (await b.post("ask", {})).json()) as DevicesState;
  expect((await b.get(laptop)).asks).toHaveLength(1);
  expect((await b.post("answer", laptop, { id: mine!.id, number: mine!.number })).status).toBe(200);
  // It doesn't come back by itself, and can be let in again
  expect((await b.get(b.phone)).you).toBeNull();
  expect((await b.post("restore", laptop, { id })).status).toBe(200);
  expect((await b.get(b.phone)).you).toMatchObject({ kind: "phone" });
});

test("way back: on a new board without a phone the first browser counts at once, and no second one", async () => {
  const net = tailnet();
  delete net.nodes.phone;
  const b = start({ net });
  const first = await b.post("ask", {});
  expect(await first.json()).toMatchObject({ you: { kind: "browser", since: "first" } });
  const key = { [DEVICE_HEADER]: first.headers.get(DEVICE_HEADER)! };
  expect((await b.get(key)).you).not.toBeNull();

  const second = (await (await b.post("ask", b.laptop)).json()) as DevicesState;
  expect(second.mine).toMatchObject({ state: "open" });
  expect((await b.get(key)).asks).toHaveLength(1);
  expect((await b.post("answer", key, { id: second.mine!.id, number: second.mine!.number })).status).toBe(200);
});

test("the first browser is announced in the feed like a phone is", async () => {
  const net = tailnet();
  delete net.nodes.phone;
  const b = start({ net });
  await b.post("ask", { ...b.laptop, "user-agent": "Mozilla/5.0 (Macintosh) Version/19 Safari/605" });
  expect((await b.feed())[0]).toStartWith("Safari on laptop is one of your devices now");
});

test("while Tailscale doesn't answer, nobody but Board's own computer can be first", async () => {
  const net = tailnet();
  net.down = true;
  const b = start({ net });
  const res = await b.post("ask", b.laptop);
  expect([res.status, res.headers.get(DEVICE_HEADER)]).toEqual([409, null]);
  expect(((await res.json()) as { error: string }).error).toContain("Tailscale isn’t answering");
  // Nor who only says that they are there
  const { "x-board-helper": _, ...said } = b.laptop;
  expect((await b.post("ask", said)).status).toBe(409);
  expect(b.access.devices.list()).toEqual([]);
  // The phone is what counts once it is back
  net.down = false;
  expect((await b.post("ask", b.laptop)).status).toBe(201);
  expect((await b.get(b.phone)).you).toMatchObject({ kind: "phone" });

  net.down = true;
  const other = start({ net });
  expect(await (await other.post("ask", {})).json()).toMatchObject({ you: { since: "first", computer: "studio" } });
  expect((await other.feed())[0]).toContain("on studio is one of your devices now");
});

test("way back: after the last one was removed nobody is first again, and a link from Board's computer lets you in", async () => {
  for (const how of ["page", "command", "key"] as const) {
    const dir = folder();
    const net = tailnet();
    delete net.nodes.phone;
    const b = start({ dir, net });
    if (how === "key") {
      // Signed in on another network, and that was the only one
      const { id } = b.access.add("person", "iPad, Safari");
      expect(cli(dir, "remove", id)).toContain("no longer has access");
    } else {
      const first = await b.post("ask", {});
      const you = { [DEVICE_HEADER]: first.headers.get(DEVICE_HEADER)! };
      const { id } = b.access.devices.list()[0]!;
      if (how === "page") expect((await b.post("remove", you, { id })).status).toBe(200);
      else expect(cli(dir, "remove", id)).toContain("board access invite");
    }
    for (const who of [b.laptop, {}]) expect((await b.post("ask", who)).status).toBe(409);
    b.stop();
    const again = start({ dir, net });
    expect((await again.post("ask", {})).status).toBe(409);
    expect(again.access.devices.list()).toEqual([]);

    const code = /#code=([\w-]+)/.exec(cli(dir, "invite"))![1]!;
    const res = await again.call("POST", "/api/access/signin", { origin: again.base }, { code });
    const you = { [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER)! };
    expect((await again.get(you)).you).toMatchObject({ kind: "browser" });
    // And that one can confirm the next
    const { mine } = (await (await again.post("ask", again.laptop)).json()) as DevicesState;
    expect((await again.post("answer", you, { id: mine!.id, number: mine!.number })).status).toBe(200);
    again.stop();
  }
}, 20_000);

test("an old iPad that never opened Board keeps nobody from anything, and `board access` can remove it", async () => {
  const dir = folder();
  const net = tailnet();
  net.nodes = { laptop: net.nodes.laptop!, ipad: net.node("nPad", "old-ipad", "iOS", "100.64.0.50") };
  const b = start({ dir, net });
  // It could still be the human's, so nobody else is first
  expect((await b.post("ask", b.laptop)).status).toBe(201);
  expect((await b.get(b.laptop)).confirmOn).toBe("old-ipad");
  const code = /#code=([\w-]+)/.exec(cli(dir, "invite"))![1]!;
  const res = await b.call("POST", "/api/access/signin", { origin: b.base }, { code });
  const you = { [DEVICE_HEADER]: res.headers.get(DEVICE_HEADER)! };
  const { asks } = await b.get(you);
  expect(asks).toHaveLength(1);
  expect((await b.post("answer", you, { id: asks[0]!.id, number: null })).status).toBe(200);

  const status = JSON.stringify({
    BackendState: "Running",
    Self: { ID: "nStudio", DNSName: "studio.example.ts.net.", OS: "macOS", UserID: 1, TailscaleIPs: ["100.64.0.1"] },
    Peer: { a: { ID: "nPad", DNSName: "old-ipad.example.ts.net.", OS: "iOS", UserID: 1, TailscaleIPs: ["100.64.0.50"] } },
  });
  const tailscale = path.join(dir, "tailscale");
  writeFileSync(tailscale, `#!/bin/sh\necho '${status}'\n`, { mode: 0o755 });
  const there = { BOARD_TAILSCALE_BIN: tailscale };
  expect(cli(dir, there, "list")).toMatch(/old-ipad +counts once it opens Board/);
  expect(cli(dir, there, "remove", "old-ipad")).toContain("no longer counts as yours");
  expect(cli(dir, there, "list")).toMatch(/old-ipad +\w+ +removed/);
  expect((await b.get(from(b, "100.64.0.50"))).you).toBeNull();
  expect((await b.get(b.laptop)).confirmOn).toBe("another device");
}, 20_000);

test("your devices still count while the access file can't be written", async () => {
  const b = start({ dir: folder() });
  const laptop = await b.confirm(b.laptop);
  await b.get(b.phone);
  (b.access as unknown as { db: Database }).db.exec("PRAGMA query_only = 1");
  const error = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => error.mockRestore());
  for (let minutes = 0; minutes < 3; minutes++) {
    setSystemTime(Date.now() + 5 * 60_000);
    // The first one of each minute is when it is written down
    expect((await b.get(b.phone)).you).toMatchObject({ kind: "phone" });
    expect((await b.get(laptop)).you).toMatchObject({ kind: "browser" });
  }
  // Said once, and one that is new has to wait until it can be
  expect(error).toHaveBeenCalledTimes(1);
  b.net.nodes.new = b.net.node("nNew", "iphone-new", "iOS", "100.64.0.77");
  expect((await b.get(from(b, "100.64.0.77"))).you).toBeNull();
});

test("where there is a phone, nobody can be first, not even before it opened Board", async () => {
  const b = start();
  expect((await b.post("ask", {})).status).toBe(201);
  expect(b.access.devices.list()).toEqual([]);
  expect((await b.get({})).confirmOn).toBe("iphone");
});

test("removing a browser ends it at once", async () => {
  const b = start();
  const laptop = await b.confirm(b.laptop);
  const { you } = await b.get(laptop);
  expect((await b.post("remove", b.laptop, { id: you!.id })).status).toBe(403);
  expect((await b.post("remove", b.phone, { id: you!.id })).status).toBe(200);
  expect((await b.get(laptop)).you).toBeNull();
});

// ---- Older and newer versions with the same files

test("an older version reads the same access file, and what it does there stays", () => {
  const file = path.join(folder(), ACCESS_FILE);
  // As it was made before Board knew any devices
  const old = new Database(file, { create: true });
  old.exec(`
    CREATE TABLE keys (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, hash BLOB NOT NULL, created_at TEXT NOT NULL, used_at TEXT, used_from TEXT);
    CREATE TABLE codes (hash BLOB PRIMARY KEY, link BLOB NOT NULL, until INTEGER NOT NULL, key_id TEXT);
  `);
  old.query("INSERT INTO keys VALUES ('aaaaaaaa', 'agent', 'ci', x'00', '2026-01-01', NULL, NULL)").run();
  const now = new Access(file);
  now.devices.phone("nPhone", "iphone", [PHONE]);
  expect(now.list()).toHaveLength(1);
  old.query("INSERT INTO keys VALUES ('bbbbbbbb', 'person', 'mac', x'00', '2026-01-02', NULL, NULL)").run();
  expect(old.query("SELECT count(*) AS n FROM keys").get()).toEqual({ n: 2 });
  now.close();
  old.close();
  const again = new Access(file);
  expect(again.list()).toHaveLength(2);
  expect(again.devices.phones()).toMatchObject([{ name: "iphone" }]);
  again.close();
});
