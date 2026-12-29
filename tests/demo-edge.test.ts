import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Door, FIRST, MOST } from "../demo/door";
import { edge, type Env } from "../demo/edge";
import { MOST_BYTES, MOST_IN_ALL, Visit } from "../demo/visit";
import { MOST_PER_BOARD, VisitorsBoard } from "../demo/visitor";
import { drawLogos, drawPictures } from "../scripts/build-demo";
import { networks } from "../src/shared/networks";

/** The demo as Cloudflare runs it, with stand-ins for what is Cloudflare's. */

const DEMO = "https://demo.board.example";
const HOUR = 3600_000;
const { pictures, files } = drawPictures();
const logos = await drawLogos();

const stops: Array<() => unknown> = [];
afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop();
  setSystemTime();
});

class Storage {
  kept = new Map<string, unknown>();
  alarmAt = 0;
  writes = 0;
  sql = {
    db: new Database(":memory:"),
    exec: (query: string, ...values: Array<string | number>) => {
      const rows = this.sql.db.query(query).all(...values) as Array<Record<string, unknown>>;
      return { toArray: () => rows };
    },
  };
  get = async <T>(key: string) => structuredClone(this.kept.get(key)) as T | undefined;
  put = async (key: string, value: unknown) => void (this.writes++, this.kept.set(key, structuredClone(value)));
  setAlarm = async (at: number) => void (this.alarmAt = at);
  deleteAll = async () => this.kept.clear();
}

/** One end of a socket hears what the other sends, once it listens. */
class Socket extends EventTarget {
  other!: Socket;
  private early: string[] | null = [];
  accept() {
    const { early } = this;
    this.early = null;
    for (const data of early ?? []) this.other.send(data);
  }
  send(data: string) {
    if (this.other.early) this.other.early.push(data);
    else this.other.dispatchEvent(new MessageEvent("message", { data }));
  }
  close() {
    this.other.dispatchEvent(new Event("close"));
  }
}

function demo({ perHome = 300, perBlock = 1000 } = {}) {
  const kv = new Map<string, Uint8Array>();
  const boards = new Map<string, { board: VisitorsBoard; storage: Storage; sockets: Socket[]; got: Request[] }>();
  const doorStorage = new Storage();
  const door = new Door({ storage: doorStorage });
  let isDoorThere = true;
  let isDoorStuck = false;
  const visits: Visit[] = [];
  const answers: Response[] = [];

  /** As often as it is asked, and never again within this test. */
  const limit = (most: number) => {
    const used = new Map<string, number>();
    return {
      limit: async ({ key }: { key: string }) => {
        used.set(key, (used.get(key) ?? 0) + 1);
        return { success: used.get(key)! <= most };
      },
    };
  };
  const make = async (opts: { url: string; since: number; saved: Uint8Array | null }) => {
    const visit = new Visit({ ...opts, pictures, logos, second: 1 });
    visits.push(visit);
    return visit;
  };
  function boardOf(name: string) {
    let there = boards.get(name);
    if (!there) {
      const storage = new Storage();
      const sockets: Socket[] = [];
      const room = { acceptWebSocket: (s: never) => void sockets.push(s), getWebSockets: () => sockets as never[], waitUntil: () => {}, storage };
      there = { board: new VisitorsBoard(room, env, make), storage, sockets, got: [] };
      boards.set(name, there);
    }
    return there;
  }
  const env: Env = {
    ASSETS: { fetch: async () => new Response("<title>Board</title>", { headers: { "content-type": "text/html" } }) },
    VISITOR: {
      idFromName: (name) => ({ name }),
      get: (id) => ({
        fetch: async (req) => {
          const there = boardOf((id as { name: string }).name);
          there.got.push(req);
          const res = await there.board.fetch(req);
          answers.push(res);
          return res;
        },
      }),
    },
    DOOR: {
      idFromName: (name) => ({ name }),
      get: () => ({
        fetch: (req) => (isDoorStuck ? new Promise(() => {}) : isDoorThere ? door.fetch(req) : Promise.reject(new Error("overloaded"))),
      }),
    },
    KEPT: {
      get: async (key) => (kv.get(key)?.slice().buffer as ArrayBuffer | undefined) ?? null,
      put: async (key, value) => void kv.set(key, value),
    },
    PER_HOME: limit(perHome),
    PER_BLOCK: limit(perBlock),
  };
  stops.push(() => visits.forEach((v) => clearTimers(v)), () => boards.forEach(({ board }) => (board as unknown as { putAway(): void }).putAway()));

  const ask = (path: string, { ip = "203.0.113.7", id, ...init }: RequestInit & { ip?: string; id?: string } = {}) =>
    edge(
      new Request(DEMO + path, {
        ...init,
        headers: { "cf-connecting-ip": ip, ...(id && { cookie: `__Host-visit=${id}` }), ...(init.method && init.method !== "GET" && { origin: DEMO }), ...(init.headers as object) },
      }),
      env
    );
  return {
    ask,
    boards,
    kv,
    answers,
    doorStorage,
    doorIsGone: () => (isDoorThere = false),
    doorIsStuck: () => (isDoorStuck = true),
    /** The board while it is awake, and what is written down of what it cost. */
    awake: (id: string) => (boards.get(id)?.board as unknown as { visit: Visit | null } | undefined)?.visit ?? null,
    bill: (id: string) => boards.get(id)!.storage.kept.get("bill") as { spent: number; may: number },
    /** What is only in memory is lost, as when nothing happens for a while, or when Cloudflare ends it without a word. */
    evict: (id: string) => {
      const { board, storage, sockets } = boards.get(id)!;
      const gone = board as unknown as { timer?: Timer; visit: Visit | null };
      clearTimeout(gone.timer);
      gone.visit?.stop();
      gone.visit = null;
      const room = { acceptWebSocket: (s: never) => void sockets.push(s), getWebSockets: () => sockets as never[], waitUntil: () => {}, storage };
      boards.set(id, { board: new VisitorsBoard(room, env, make), storage, sockets, got: [] });
    },
  };
}
const clearTimers = (visit: Visit) => {
  try {
    visit.stop();
  } catch {
    // It was put away
  }
};
let n = 0;
const newId = () => Date.now().toString(36).padStart(8, "0") + (++n).toString(16).padStart(24, "0");
/** From another home each time, in another provider's part of the net. */
const elsewhere = (i: number) => `${1 + (i % 200)}.${Math.floor(i / 200) % 250}.${Math.floor(i / 50_000)}.1`;
const pass = (ms: number) => setSystemTime(new Date(Date.now() + ms));
/** A second takes 20 milliseconds. */
function hurry(): void {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void, ms = 0) => real(run, ms / 50)) as typeof setTimeout;
  stops.push(() => (globalThis.setTimeout = real));
}
const until = async (isSo: () => boolean) => {
  for (let i = 0; i < 400 && !isSo(); i++) await Bun.sleep(5);
  expect(isSo()).toBe(true);
};

describe("a request to the demo", () => {
  test("takes only what a page needs to say along to the board", async () => {
    const { ask, boards } = demo();
    const id = newId();
    const forged = { upgrade: "websocket", connection: "Upgrade", "x-visitor": newId(), "x-picture": "img_x", "x-from": "a b c", "x-forwarded-for": "10.0.0.1", authorization: "Bearer x", accept: "application/json" };
    expect((await ask("/api/state", { id, headers: forged })).status).toBe(200);
    const { got, sockets } = boards.get(id)!;
    expect(sockets).toHaveLength(0);
    expect(Object.fromEntries(got[0]!.headers)).toEqual({ accept: "application/json", "x-visitor": id, "x-from": "203.0.113.7 203.0.113 203.0" });
    expect([...boards.keys()]).toEqual([id]);
  });

  test("opens a socket only where the limits count it, and only so many", async () => {
    const pair = globalThis as { WebSocketPair?: unknown };
    pair.WebSocketPair = class {
      0 = new Socket();
      1 = new Socket();
      constructor() {
        [this[0].other, this[1].other] = [this[1], this[0]];
      }
    };
    // Bun has no answer with the number that a socket gets
    const Real = globalThis.Response;
    globalThis.Response = class extends Real {
      constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        super(body, init?.status === 101 ? { ...init, status: 200 } : init);
        if (init?.webSocket) Object.assign(this, { webSocket: init.webSocket });
      }
    } as typeof Response;
    stops.push(() => ((globalThis.Response = Real), delete pair.WebSocketPair));

    const { ask, boards } = demo();
    const id = newId();
    const res = await ask("/api/events", { id });
    expect(res.headers.get("content-type")).toStartWith("text/event-stream");
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let said = "";
    while (!said.includes("event: state")) said += (await reader.read()).value;
    // Many changes at once don't all come one by one, and what comes last is right
    said = "";
    const add = (i: number) => ask("/api/tasks", { id, method: "POST", body: JSON.stringify({ title: `Task no. ${i}.`, key: crypto.randomUUID() }) });
    for (let i = 0; i < 30; i++) expect((await add(i)).status).toBe(201);
    while (!said.includes("Task no. 29.")) said += (await reader.read()).value;
    expect(said.split("event: state").length).toBeLessThan(15);
    for (const path of ["/api/state", "/api/posts"]) await ask(path, { id, headers: { upgrade: "websocket" } });
    expect(boards.get(id)!.sockets).toHaveLength(1);
    // Another page starts with the whole board too, also when nothing happens
    const second = (await ask("/api/events", { id })).body!.getReader();
    expect(new TextDecoder().decode((await second.read()).value)).toContain("Task no. 29.");
    void second.cancel();
    boards.get(id)!.sockets.pop();
    const more = await Promise.all(Array.from({ length: 15 }, () => ask("/api/events", { id })));
    expect(more.filter(({ status }) => status === 429)).toHaveLength(6);

    // Whoever takes nothing of what comes is let go, before it fills the memory that everybody here shares
    const lazy = boards.get(id)!.sockets.at(-1)!;
    let closed = 0;
    lazy.addEventListener("close", () => closed++);
    for (let i = 0; i < 100 && closed === 0; i++) lazy.send("x".repeat(100_000));
    expect(closed).toBe(1);
    const last = more.filter(({ status }) => status === 200).at(-1)!.body!.getReader();
    expect(await last.read().then(() => "went on", () => "broken off")).toBe("broken off");
    for (const { body } of [...more, res]) void (body?.locked ? reader.cancel() : body?.cancel());
  });

  test("is counted by home and by block, also with IPv6, and before the page is made", async () => {
    const { ask } = demo({ perHome: 3, perBlock: 5 });
    const page = async (ip: string) => (await ask("/", { ip })).status;
    expect([await page("2001:db8:1:1::1"), await page("2001:db8:1:1::2"), await page("2001:db8:1:1:9::3")]).toEqual([200, 200, 200]);
    const res = await ask("/", { ip: "2001:db8:1:1::4" });
    expect(res.status).toBe(503);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toContain("The demo is full right now");
    // The next home in that block, and then no more
    expect([await page("2001:db8:1:2::1"), await page("2001:db8:1:3::1")]).toEqual([200, 503]);
    expect(await page("2001:db8:2:1::1")).toBe(200);
  });

  test("for something the demo doesn't have opens no board", async () => {
    const { ask, boards, doorStorage } = demo();
    for (const path of ["/api/.env", "/api/devices", "/wp-login.php", "/there", "/api/there"]) expect((await ask(path)).ok).toBe(false);
    expect((await ask("/api/tasks", { method: "PUT", body: "{}" })).status).toBe(403);
    expect(boards.size).toBe(0);
    expect(doorStorage.sql.exec("SELECT * FROM spent").toArray()).toEqual([]);
  });
});

describe("a board is awake only for as long as it is counted", () => {
  const WAIT = "/api/posts/post_demo44?wait=55&after=99";

  test("nobody can ask it to wait, not with the first thing they ask either", async () => {
    hurry();
    const { ask, awake, bill } = demo();
    for (const before of [["/api/state"], []]) {
      const id = newId();
      for (const path of before) await ask(path, { id });
      const res = await ask(WAIT, { id });
      expect([res.status, ((await res.json()) as { id: string }).id]).toEqual([200, "post_demo44"]);
      await until(() => awake(id) === null);
      expect(bill(id).spent).toBeLessThan(bill(id).may);
    }
  });

  test("Board hears only what the page adds to an address", async () => {
    const { ask, awake } = demo();
    const id = newId();
    const posts = async (search: string) => ((await (await ask(`/api/posts${search}`, { id })).json()) as { posts: Array<{ repo: string }> }).posts;
    expect(await posts("?limit=2&anything=else")).toHaveLength(2);
    const [{ repo }] = (await posts("")) as [{ repo: string }];
    expect(new Set((await posts(`?repo=${repo}&limit=50`)).map((p) => p.repo))).toEqual(new Set([repo]));
    // This would leave out everything
    expect(((await (await ask("/api/state?repo=none&since=2100-01-01", { id })).json()) as { stream: unknown[] }).stream.length).toBeGreaterThan(5);
    expect(awake(id)).not.toBeNull();
  });

  test("whatever takes too long is broken off, and so is what has no end", async () => {
    hurry();
    const { ask, awake, bill } = demo();
    for (const slow of [
      () => new Promise<Response>(() => {}),
      async () => new Response(new ReadableStream({ cancel: () => void ended++ })),
    ]) {
      const id = newId();
      await ask("/api/state", { id });
      let signal: AbortSignal | undefined;
      awake(id)!.handle = (req) => ((signal = req.signal), slow());
      const res = await ask("/api/push", { id });
      expect([res.status, await res.json()]).toEqual([503, { error: "That took too long. Try again." }]);
      expect(signal!.aborted).toBe(true);
      await until(() => awake(id) === null);
      expect(bill(id).spent).toBeLessThan(bill(id).may);
    }
    expect(ended).toBe(1);
  });
  let ended = 0;

  test("what takes a while is counted meanwhile, and ends when nothing is left for it", async () => {
    hurry();
    setSystemTime(new Date("2026-12-29T10:00:00Z"));
    const { ask, awake, bill, doorStorage } = demo();
    const id = newId();
    await ask("/api/state", { id });
    const visit = awake(id)!;
    visit.handle = () => new Promise<Response>(() => {});
    const res = ask("/api/push", { id });
    await Bun.sleep(5);
    // That costs more than it may at the beginning, and there is no more to have
    doorStorage.sql.exec("UPDATE spent SET cost = ? WHERE who = 'day everybody'", MOST.day);
    pass(40_000);
    const { status, ...answer } = await res.then(async (r) => ({ status: r.status, ...((await r.json()) as object) }));
    expect([status, answer]).toEqual([503, { error: "The demo is full right now. Try again later.", closed: true }]);
    expect(awake(id)).toBeNull();
    expect(bill(id).spent).toBeGreaterThan(40 * 1.6);
    // Whatever was still going on there can't begin anything
    const left = visit as unknown as { handle?: unknown; later(seconds: number, run: () => void): void; timers: Set<unknown> };
    delete left.handle;
    expect((await visit.live()).status).toBe(503);
    left.later(0, () => {});
    expect(left.timers.size).toBe(0);
  });

  test("it stops when it is put away, also when nothing can be saved", async () => {
    hurry();
    const { ask, awake, kv, bill } = demo();
    const id = newId();
    await ask("/api/tasks", { id, method: "POST", body: JSON.stringify({ title: "Water the plants", key: crypto.randomUUID() }) });
    const visit = awake(id)!;
    visit.save = () => {
      throw new Error("Out of memory");
    };
    let stopped = 0;
    const { stop } = visit;
    visit.stop = () => (stopped++, stop.call(visit));
    await until(() => awake(id) === null);
    expect([stopped, kv.size]).toEqual([1, 0]);
    expect(bill(id).spent).toBeLessThan(bill(id).may);
    expect((await ask("/api/state", { id })).status).toBe(200);
  });

  test("a counter that never answers is a no", async () => {
    hurry();
    const { ask, awake, doorIsStuck } = demo();
    const id = newId();
    doorIsStuck();
    for (const path of ["/", "/api/state", "/api/health"]) expect([path, (await ask(path, { id })).status]).toEqual([path, 503]);
    expect(awake(id)).toBeNull();
  });

  test("nobody has to take an answer for the board to be done with it", async () => {
    const { ask, answers } = demo();
    const res = await ask("/api/state", { id: newId() });
    expect(answers.map(({ bodyUsed }) => bodyUsed)).toEqual([true]);
    expect(((await res.json()) as { stream: unknown[] }).stream.length).toBeGreaterThan(5);
  });
});

describe("another website", () => {
  const from = (site: string, mode: string, dest: string, more = {}) => ({ "sec-fetch-site": site, "sec-fetch-mode": mode, "sec-fetch-dest": dest, ...more });

  test("can't use up the demo with its own visitors", async () => {
    const { ask, boards, doorStorage } = demo({ perHome: 3, perBlock: 3 });
    const origin = { origin: "https://other.example" };
    for (const [path, headers, method = "GET"] of [
      ["/", from("cross-site", "no-cors", "image")],
      ["/", from("cross-site", "navigate", "iframe")],
      ["/", from("cross-site", "no-cors", "embed")],
      ["/", from("cross-site", "navigate", "document", origin), "POST"],
      ["/api/state", from("cross-site", "no-cors", "image")],
      ["/api/state", from("cross-site", "cors", "empty", origin)],
      ["/api/events", from("cross-site", "cors", "empty", origin)],
      ["/api/health", from("cross-site", "no-cors", "script")],
      ["/api/tasks", from("cross-site", "no-cors", "empty", origin), "POST"],
      ["/api/posts", { origin: "null" }, "POST"],
    ] as Array<[string, Record<string, string>, string?]>) {
      expect([path, headers, (await ask(path, { headers, method, body: method === "POST" ? "{}" : undefined })).status]).toEqual([path, headers, 403]);
    }
    expect(boards.size).toBe(0);
    expect(doorStorage.sql.exec("SELECT * FROM spent").toArray()).toEqual([]);
    // Nor what their home may ask for in a minute
    expect((await ask("/")).status).toBe(200);
  });

  test("can have a link to it, and the app and the page can ask for everything", async () => {
    const { ask } = demo();
    for (const site of ["cross-site", "same-site", "none", "same-origin"]) {
      expect((await ask("/", { headers: from(site, "navigate", "document") })).status).toBe(200);
    }
    // As the page's own service worker sends it
    expect((await ask("/", { headers: from("same-origin", "navigate", "empty") })).status).toBe(200);
    const id = newId();
    const task = (headers: Record<string, string>) =>
      ask("/api/tasks", { id, method: "POST", headers, body: JSON.stringify({ title: "Water the plants", key: crypto.randomUUID() }) });
    expect((await ask("/api/state", { id, headers: from("same-origin", "cors", "empty") })).status).toBe(200);
    expect((await task(from("same-origin", "cors", "empty", { origin: DEMO }))).status).toBe(201);
    // The app says only where it is from
    expect((await ask("/api/state", { id, headers: { origin: DEMO } })).status).toBe(200);
    expect((await task({ origin: DEMO })).status).toBe(201);
  });
});

describe("what the demo keeps", () => {
  test("is nothing of a picture that was sent, wherever it is kept", async () => {
    const { ask, boards, kv, evict } = demo();
    const id = newId();
    const mark = "a mark that no other picture has ".repeat(400);
    const picture = Buffer.concat([[...files.values()][0]!, Buffer.from(mark)]);
    const res = await ask("/api/images", { id, method: "POST", body: picture, headers: { "content-type": "image/png" } });
    expect(res.status).toBe(201);
    const { id: name, width } = (await res.json()) as { id: string; width: number };
    expect([name, width > 0]).toEqual([expect.stringMatching(/^img_[0-9a-f]{20}$/), true]);
    // It is put away by itself
    for (let i = 0; i < 300 && kv.size === 0; i++) await Bun.sleep(10);
    const kept = Buffer.from(Bun.gunzipSync([...kv.values()][0]!.slice()));
    expect(kept.includes(name)).toBe(true);
    for (const part of ["a mark that no", mark.slice(5, 25)]) expect(kept.includes(part)).toBe(false);
    expect(kept.includes(picture.subarray(60, 90))).toBe(false);
    expect(JSON.stringify([...boards.get(id)!.storage.kept])).not.toContain("mark");

    // And the board goes on from there, though nothing of it was left in memory
    evict(id);
    const post = { agent: "you", state: "note", message: "Look at this", images: [name] };
    expect((await ask("/api/posts", { id, method: "POST", body: JSON.stringify(post) })).status).toBe(201);
    expect(JSON.stringify(await (await ask("/api/state", { id })).json()).includes(name)).toBe(true);
  });
});

describe("what the demo costs", () => {
  /** Each takes as much as it gets, one after the other, until nobody gets anything. Every time from a counter that was put away. */
  const takeAll = async (storage: Storage, ips: string[], step = 1000) => {
    for (let on = ips; on.length > 0; ) {
      const door = new Door({ storage });
      const got = [];
      for (const ip of on) if (await mayCost(door, ip, step)) got.push(ip);
      on = got;
    }
  };
  const mayCost = async (door: Door, ip: string, takes = 0) =>
    (await door.fetch(new Request("https://door/", { headers: { "x-from": networks(ip).join(" "), "x-takes": String(takes) } }))).ok;
  const counted = (storage: Storage, who: string) =>
    Number(storage.sql.exec("SELECT cost FROM spent WHERE who = ? AND until > ?", who, Date.now()).toArray()[0]?.cost ?? 0);

  test("is counted for everybody together, and a few people can't use it up for the others", async () => {
    setSystemTime(new Date("2026-12-29T00:00:00Z"));
    const storage = new Storage();
    const lets = (ip: string) => mayCost(new Door({ storage }), ip);
    // 60 addresses at 5 providers
    const few = Array.from({ length: 60 }, (_, i) => `${20 + (i % 5)}.${i % 5}.${i % 3}.${i}`);
    for (let hour = 0; hour < 24; hour++) {
      await takeAll(storage, few, 10_000);
      expect(counted(storage, "hour everybody")).toBeLessThan(MOST.hour / 3);
      // Somebody else, at another provider and at one of theirs
      expect([await lets("99.1.2.3"), await lets("20.0.9.1")]).toEqual([true, true]);
      if (hour < 23) pass(HOUR);
    }
    expect(counted(storage, "day everybody")).toBeLessThan(MOST.day / 3);

    // 12 homes at one provider, and one that has it all
    pass(HOUR);
    await takeAll(storage, Array.from({ length: 12 }, (_, i) => `2001:db8:${1 + (i % 3)}:${i}::1`));
    expect([await lets("2001:db8:77:1::9"), await lets("2001:db8:1:77::9")]).toEqual([true, true]);
    expect(await mayCost(new Door({ storage }), "2001:db8:1:0::9", 1000)).toBe(false);
  });

  test("never comes to more than it may, from however many it comes", async () => {
    setSystemTime(new Date("2026-12-29T00:00:00Z"));
    const storage = new Storage();
    const everybody = Array.from({ length: 2000 }, (_, i) => elsewhere(i * 7));
    for (let hour = 0; hour < 7; hour++) {
      await takeAll(storage, everybody, 2000);
      expect(counted(storage, "hour everybody")).toBeLessThanOrEqual(MOST.hour);
      pass(HOUR);
    }
    expect(counted(storage, "day everybody")).toBeGreaterThan(MOST.day * 0.8);
    expect(counted(storage, "day everybody")).toBeLessThanOrEqual(MOST.day);
    expect(MOST.day).toBe(15e6);
  });

  test("the counts say nothing about who it was, and are gone when the day is over", async () => {
    setSystemTime(new Date("2026-12-29T10:00:00Z"));
    const { ask, doorStorage } = demo();
    expect((await ask("/api/state", { id: newId() })).status).toBe(200);
    const all = () => JSON.stringify([doorStorage.sql.exec("SELECT * FROM spent").toArray(), doorStorage.sql.exec("SELECT * FROM salt").toArray()]);
    expect(all()).toContain("hour everybody");
    expect(all()).not.toMatch(/203\.0/);
    expect(new Date(doorStorage.alarmAt).toISOString()).toBe("2026-12-30T00:00:00.000Z");
    setSystemTime(new Date(doorStorage.alarmAt));
    await new Door({ storage: doorStorage }).alarm();
    expect(all()).toBe("[[],[]]");
  });

  test("somebody who comes when it is full reads that, and whoever is in stays in", async () => {
    setSystemTime(new Date("2026-12-29T10:00:00Z"));
    const { ask, doorStorage, doorIsGone } = demo();
    const early = newId();
    expect((await ask("/api/state", { id: early })).status).toBe(200);
    doorStorage.sql.exec("UPDATE spent SET cost = ? WHERE who = 'day everybody'", MOST.day);

    const page = await ask("/");
    expect([page.status, page.headers.get("retry-after"), page.headers.get("cache-control"), page.headers.get("x-frame-options")]).toEqual([503, "600", "no-store", "DENY"]);
    expect(await page.text()).toContain("Try again later, or get a Board of your own.");
    const late = newId();
    for (const path of ["/api/state", "/api/events", "/api/health"]) {
      const res = await ask(path, { id: late });
      expect([path, res.status, await res.json()]).toEqual([path, 503, { error: "The demo is full right now. Try again later.", closed: true }]);
    }
    expect((await ask("/", { id: early })).status).toBe(200);
    expect((await ask("/api/state", { id: early })).status).toBe(200);
    // In their next hour they have to come in again
    pass(HOUR);
    expect((await ask("/api/state", { id: early })).status).toBe(503);
    doorIsGone();
    expect((await ask("/")).status).toBe(503);
  });

  test("one board stops at its limit, whatever is done with it and however often it is put away", async () => {
    setSystemTime(new Date("2026-12-29T10:00:00Z"));
    const { ask, boards, evict } = demo({ perHome: Infinity, perBlock: Infinity });
    const id = newId();
    // Something every second, so it never rests
    let seconds = 0;
    while ((await ask("/api/push", { id })).ok) {
      pass(1000);
      if (++seconds % 100 === 0) {
        (boards.get(id)!.board as unknown as { putAway(): void }).putAway();
        evict(id);
      }
    }
    expect(seconds).toBeGreaterThan(400);
    expect(seconds * 1.6).toBeLessThan(MOST_PER_BOARD);
    const res = await ask("/api/state", { id });
    expect([res.status, await res.json()]).toEqual([429, { error: "That's a lot for one demo. It starts over within the hour.", closed: true }]);
    evict(id);
    expect((await ask("/api/state", { id })).status).toBe(429);
    pass(HOUR);
    expect((await ask("/api/state", { id })).status).toBe(200);
  });

  test("nothing goes uncounted when a board is ended without a word, however often", async () => {
    setSystemTime(new Date("2026-12-29T10:00:00Z"));
    const { ask, evict, doorStorage } = demo({ perHome: Infinity, perBlock: Infinity });
    const id = newId();
    let seconds = 0;
    // Every 10 minutes, then at moments that don't fit with when it is written down
    for (const every of [600, 600, 47, 13, 5, 1]) {
      for (let i = 0; i < every && (await ask("/api/push", { id })).ok; i++, seconds++) {
        pass(1000);
        expect(seconds * 1.6).toBeLessThan(counted(doorStorage, "hour everybody"));
      }
      evict(id);
    }
    expect(seconds).toBeGreaterThan(400);
    expect(counted(doorStorage, "hour everybody")).toBe(MOST_PER_BOARD);
    expect((await ask("/api/push", { id })).status).toBe(429);
  });

  test("a board that is only opened counts as little, and one that is full of words takes no more", async () => {
    const { ask, evict, doorStorage } = demo({ perHome: Infinity, perBlock: Infinity });
    const id = newId();
    expect((await ask("/api/state", { id })).status).toBe(200);
    expect(counted(doorStorage, "day everybody")).toBe(FIRST);
    const said: number[] = [];
    for (let i = 0; i < 20; i++) {
      said.push((await ask("/api/tasks", { id, method: "POST", body: JSON.stringify({ title: `Long ${i}`, instructions: "é".repeat(9_900), key: crypto.randomUUID() }) })).status);
    }
    expect(said).toEqual([...Array(6).fill(201), ...Array(14).fill(429)]);
    expect((await (await ask("/api/state", { id })).arrayBuffer()).byteLength).toBeLessThan(3 * MOST_IN_ALL);
    evict(id);
    expect((await ask("/api/state", { id })).status).toBe(200);
  });

  test("what a board has cost is forgotten with its hour", async () => {
    const { ask, boards, evict } = demo();
    const id = newId();
    await ask("/api/tasks", { id, method: "POST", body: JSON.stringify({ title: "x".repeat(MOST_BYTES / 2) }) });
    const { storage } = boards.get(id)!;
    expect(storage.alarmAt).toBeGreaterThan(Date.now());
    setSystemTime(new Date(storage.alarmAt));
    // Also while somebody is still on it
    await boards.get(id)!.board.alarm();
    (boards.get(id)!.board as unknown as { putAway(): void }).putAway();
    expect(storage.kept.size).toBe(0);
    evict(id);
    expect((await ask("/api/state", { id })).status).toBe(200);
    await boards.get(id)!.board.alarm();
    expect(storage.kept.size).toBe(1);
  });
});

test("on Cloudflare no file of Board thinks it was started by itself", () => {
  // They are one file there, which is the one that is started. Cloudflare refuses it if the part for that runs
  const config = readFileSync(new URL("../demo/wrangler.jsonc", import.meta.url), "utf8");
  expect(Bun.JSONC.parse(config)).toMatchObject({ define: { "import.meta.main": "false" } });
});
