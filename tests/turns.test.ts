import { afterEach, expect, spyOn, test } from "bun:test";
import { crc32, deflateSync } from "node:zlib";
import { startBoardServer } from "../src/server";
import { Turns } from "../src/server/turns";

const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).reverse().forEach((stop) => stop()));

test("so many at a time, so many wait, and whoever comes after those is told so", async () => {
  const turns = new Turns(2, 3);
  let [now, most] = [0, 0];
  const work = (n: number) => turns.take(async () => {
    most = Math.max(most, ++now);
    await Bun.sleep(5);
    now--;
    // Some fail, and still give their place back
    if (n % 2) throw new Error("broken");
    return n;
  }).catch(() => "failed");
  expect(await Promise.all([0, 1, 2, 3, 4, 5, 6].map(work))).toEqual([0, "failed", 2, "failed", 4, null, null]);
  expect([now, most]).toEqual([0, 2]);
  expect(await Promise.all([0, 2, 4, 6, 8].map(work))).toEqual([0, 2, 4, 6, 8]);
  expect(most).toBe(2);
});

test("whoever has gone takes no place, not while waiting and not after", async () => {
  const turns = new Turns(1, 1);
  const [first, second] = [new AbortController(), new AbortController()];
  let [finish, did] = [() => {}, 0];
  const running = turns.take(() => new Promise<string>((done) => (finish = () => done("done"))), first.signal);
  const waits = turns.take(async () => ++did, second.signal);
  expect(await turns.take(async () => ++did)).toBeNull();
  second.abort();
  expect(await waits).toBeNull();
  const next = turns.take(async () => ++did);
  first.abort();
  finish();
  expect(await running).toBeNull();
  expect(await next).toBe(1);
  expect(await turns.take(async () => ++did, second.signal)).toBeNull();
  expect(did).toBe(1);
});

const be32 = (n: number) => Buffer.from([n >>> 24, n >>> 16, n >>> 8, n]);
const chunk = (kind: string, data: Uint8Array) => {
  const named = Buffer.concat([Buffer.from(kind), data]);
  return Buffer.concat([be32(data.length), named, be32(crc32(named))]);
};
/** Grey, 24 megapixels in a file of some KB, and it says where it was made. */
const [WIDTH, HEIGHT] = [6000, 4000];
const large = (grey: number) => {
  const pixels = Buffer.alloc((WIDTH + 1) * HEIGHT, grey);
  for (let y = 0; y < HEIGHT; y++) pixels[y * (WIDTH + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", Buffer.concat([be32(WIDTH), be32(HEIGHT), Buffer.from([8, 0, 0, 0, 0])])),
    chunk("tEXt", Buffer.from("Location\0SECRET")),
    chunk("IDAT", deflateSync(pixels, { level: 1 })),
    chunk("IEND", new Uint8Array()),
  ]);
};

function board() {
  const running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  const base = `http://127.0.0.1:${running.server.port}`;
  const start = Bun.spawn;
  const compares = { now: 0, most: 0, all: 0, onStart: () => {} };
  const spy = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof start>) => {
    const child = start(...args);
    compares.most = Math.max(compares.most, ++compares.now);
    compares.all++;
    void child.exited.then(() => compares.now--);
    compares.onStart();
    return child;
  }) as typeof start);
  stops.push(() => spy.mockRestore(), running.stop);
  const upload = (body: Uint8Array, signal?: AbortSignal) =>
    fetch(`${base}/api/images`, { method: "POST", body: body as Uint8Array<ArrayBuffer>, headers: { origin: base }, signal });
  return { ...running, base, compares, upload };
}

test("large pictures that arrive at once are compared one after the other, and each loses where it was made", async () => {
  const b = board();
  const all = await Promise.all([10, 50, 90, 130, 170, 210].map((grey) => b.upload(large(grey))));
  expect(all.map((res) => res.status)).toEqual([201, 201, 201, 201, 201, 201]);
  expect(b.compares).toMatchObject({ now: 0, most: 1, all: 6 });
  const ids = await Promise.all(all.map(async (res) => ((await res.json()) as { id: string }).id));
  expect(new Set(ids).size).toBe(6);
  for (const id of ids) {
    expect(Buffer.from(b.db.getImage(id)!.data).includes("SECRET")).toBe(false);
  }
});

test("when too many wait, the next is told to try again and nothing of it is kept", async () => {
  const b = board();
  const all = await Promise.all(Array.from({ length: 20 }, (_, i) => b.upload(large(i * 10))));
  const late = all.filter((res) => res.status !== 201);
  expect(late.length).toBeGreaterThan(0);
  for (const res of late) {
    expect([res.status, res.headers.get("retry-after"), await res.text()]).toEqual([503, "5", "Too many pictures at once. Try again in a few seconds."]);
  }
  expect(b.db.db.query("SELECT count(*) AS n FROM images").get()).toEqual({ n: 20 - late.length });
  expect(b.compares.most).toBe(1);
}, 30_000);

test("an upload that is broken off makes room for the next, and isn't kept", async () => {
  const b = board();
  const [running, waiting] = [new AbortController(), new AbortController()];
  const started = new Promise<void>((yes) => (b.compares.onStart = yes));
  const first = b.upload(large(10), running.signal).catch(() => "gone");
  await started;
  const second = b.upload(large(20), waiting.signal).catch(() => "gone");
  await Bun.sleep(50);
  waiting.abort();
  running.abort();
  expect([await first, await second]).toEqual(["gone", "gone"]);
  expect((await b.upload(large(30))).status).toBe(201);
  expect(b.compares).toMatchObject({ now: 0, most: 1, all: 2 });
  expect(b.db.db.query("SELECT count(*) AS n FROM images").get()).toEqual({ n: 1 });
});
