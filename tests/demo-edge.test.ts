import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { Door, MOST } from "../demo/door";
import { edge, type Env } from "../demo/edge";
import { MOST_BYTES, Visit } from "../demo/visit";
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

/** One end of a socket hears what the other sends. */
class Socket extends EventTarget {
  other!: Socket;
  accept() {}
  send(data: string) {
    this.other.dispatchEvent(new MessageEvent("message", { data }));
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
  const visits: Visit[] = [];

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
        fetch: (req) => {
          const there = boardOf((id as { name: string }).name);
          there.got.push(req);
          return there.board.fetch(req);
        },
      }),
    },
    DOOR: {
      idFromName: (name) => ({ name }),
      get: () => ({ fetch: (req) => (isDoorThere ? door.fetch(req) : Promise.reject(new Error("overloaded"))) }),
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
    doorStorage,
    doorIsGone: () => (isDoorThere = false),
    /** What is only in memory is lost, as when nothing happens for a while. */
    evict: (id: string) => {
      const { storage, sockets } = boards.get(id)!;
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
    const more = await Promise.all(Array.from({ length: 10 }, () => ask("/api/events", { id })));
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
    expect(doorStorage.sql.exec("SELECT * FROM opened").toArray()).toEqual([]);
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
  test("is counted for everybody together, and no home, block or provider can use it up", async () => {
    setSystemTime(new Date("2026-12-29T10:00:00Z"));
    const { ask, doorStorage } = demo();
    /** Opens as many as it can. */
    const open = async (tries: number, ip: (i: number) => string) => {
      // It is put away whenever nobody comes for a while
      const door = new Door({ storage: doorStorage });
      let opened = 0;
      for (let i = 0; i < tries; i++) {
        const req = new Request("https://door/", { method: "POST", headers: { "x-from": networks(ip(i)).join(" ") } });
        if ((await door.fetch(req)).ok) opened++;
      }
      return opened;
    };
    expect(await open(100, () => "203.0.113.7")).toBe(MOST.hour / 50);
    expect(await open(300, (i) => `2001:db8:1:${i}::1`)).toBe(MOST.hour / 15);
    expect(await open(800, (i) => `2001:db9:${i}:1::1`)).toBe(MOST.hour / 5);
    // Everybody else gets all that is left
    expect(await open(3000, elsewhere)).toBe(MOST.hour - MOST.hour / 50 - MOST.hour / 15 - MOST.hour / 5);
    expect((await ask("/api/health", { ip: "198.51.100.1" })).status).toBe(503);

    let opened = MOST.hour;
    for (let hour = 1; hour < 6; hour++) {
      pass(HOUR);
      opened += await open(3100, (i) => elsewhere(i + hour * 7));
    }
    expect(opened).toBe(MOST.day);
    expect(opened * (MOST_PER_BOARD / 1e6)).toBe(15);
    setSystemTime(new Date("2026-12-30T00:00:01Z"));
    expect((await ask("/api/health")).status).toBe(200);
  });

  test("the counts say nothing about who it was, and are gone when the day is over", async () => {
    setSystemTime(new Date("2026-12-29T10:00:00Z"));
    const { ask, doorStorage } = demo();
    expect((await ask("/api/state", { id: newId() })).status).toBe(200);
    const all = () => JSON.stringify([doorStorage.sql.exec("SELECT * FROM opened").toArray(), doorStorage.sql.exec("SELECT * FROM salt").toArray()]);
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
    doorStorage.sql.exec("UPDATE opened SET boards = ? WHERE who = 'day everybody'", MOST.day);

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
