import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { startBoardServer } from "../src/server";
import { imageId } from "../src/server/image-files";
import type { SendTo, T3ActionRequest, T3Thread } from "../src/shared/types";
import clean from "./pictures/clean.json";
import { png } from "./png";

const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).reverse().forEach((stop) => stop()));

const BOARD = "https://board.example.ts.net";

function board() {
  const running = startBoardServer({
    port: 0,
    dbPath: ":memory:",
    hubHost: "studio",
    boardUrl: BOARD,
    scopedListeners: [{ name: "work", port: 0, hosts: ["office"], repos: ["shop"] }],
  });
  stops.push(running.stop);
  const { hub, db } = running;
  const base = `http://127.0.0.1:${running.server.port}`;
  const scoped = `http://127.0.0.1:${running.scoped[0]!.server.port}`;
  const sent: T3ActionRequest[] = [];
  const t3 = { ok: true };
  hub.runT3Action = async (req) => {
    sent.push(req);
    return t3.ok ? { ok: true } : { ok: false, error: "T3 is not running." };
  };
  const thread = (host: string, id: string, age: number, extra: Partial<T3Thread> = {}): T3Thread => ({
    id, host, t3Url: null, projectId: "p", projectTitle: "shop", title: `Thread ${id}`, provider: "claude",
    branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "idle", latestMessage: null,
    updatedAt: new Date(Date.now() - age * 60_000).toISOString(), pullRequests: [], pendingRequests: [], ...extra,
  });
  const join = (host: string, threads: T3Thread[], relayUrl: string | null = `http://${host}:3334`) =>
    hub.syncT3Node({ host, t3Url: null, relayUrl, projects: [], workflowQuestions: [], threads });
  const upload = async (bytes: Uint8Array) => {
    const res = await fetch(`${base}/api/images`, { method: "POST", body: bytes as Uint8Array<ArrayBuffer>, headers: { origin: base } });
    return ((await res.json()) as { id: string }).id;
  };
  const send = async (body: object, to = base, headers: Record<string, string> = { origin: to }) => {
    const res = await fetch(`${to}/api/t3/action`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ action: "send", host: "studio", threadId: "a", ...body }),
    });
    return { status: res.status, ...((await res.json()) as { ok?: boolean; error?: string }) };
  };
  return { hub, db, base, scoped, sent, t3, thread, join, upload, send };
}

const key = (n: number) => `k3y00000000000000000${n}`;

test("lists the threads a message can go to, the last active first, and only on the primary board", async () => {
  const b = board();
  b.join("studio", [b.thread("studio", "a", 30), b.thread("studio", "sub", 0, { isSubagent: true })], null);
  b.join("office", [b.thread("office", "b", 5, { title: "Prices", provider: "codex" })]);
  b.join("reader", [b.thread("reader", "c", 1)], null);
  b.join("asleep", [b.thread("asleep", "d", 1)]);
  b.db.db.query("UPDATE t3_nodes SET synced_at = ? WHERE host = 'asleep'").run(new Date(Date.now() - 3_600_000).toISOString());

  const { threads } = (await (await fetch(`${b.base}/api/t3/threads`)).json()) as { threads: SendTo[] };
  expect(threads.map((t) => t.id)).toEqual(["b", "a"]);
  expect(threads[0]).toEqual({ host: "office", id: "b", project: "shop", title: "Prices", agent: "codex", updatedAt: expect.any(String) });

  const there = await fetch(`${b.scoped}/api/t3/threads`);
  expect(there.status).toBe(403);
  expect(await there.text()).not.toContain("Thread a");
});

test("a picture goes along as a link that the agent can open, once per tap", async () => {
  const b = board();
  const shot = png(1320, 2868);
  const id = await b.upload(shot);
  const body = { message: "The button is cut off", images: [id], key: key(1) };
  // Again, from a phone that never heard back
  for (let i = 0; i < 2; i++) expect((await b.send(body)).status).toBe(200);
  expect(b.sent).toHaveLength(1);
  const link = `${BOARD}/api/images/${id}.png`;
  expect(b.sent[0]!.message).toBe(`The button is cut off\n\nA picture, to download and look at:\n${link}`);
  expect(b.sent[0]).not.toHaveProperty("images");
  const got = await fetch(link.replace(BOARD, b.base));
  expect(got.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await got.arrayBuffer())).toEqual(shot);
  expect(await (await fetch(`${b.base}/api/sent/${key(1)}`)).json()).toMatchObject({ sent: true });

  // Without a word, and several
  const other = await b.upload(png(10, 20));
  await b.send({ images: [id, other], key: key(2) });
  expect(b.sent[1]!.message).toBe(`Pictures, to download and look at:\n${link}\n${BOARD}/api/images/${other}.png`);
});

test("one that T3 turns down says why, and can be sent again", async () => {
  const b = board();
  const body = { message: "Look", images: [await b.upload(png(3, 3))], key: key(1) };
  b.t3.ok = false;
  expect(await b.send(body)).toMatchObject({ status: 502, error: "T3 is not running." });
  expect(await (await fetch(`${b.base}/api/sent/${key(1)}`)).json()).toMatchObject({ sent: false });
  b.t3.ok = true;
  expect((await b.send(body)).status).toBe(200);
  expect(await b.send({ ...body, images: ["img_00000000000000000000"], key: key(2) })).toMatchObject({ status: 400 });
  expect(b.sent).toHaveLength(2);
});

test("only the human can send pictures along, and not through the restricted listener", async () => {
  const b = board();
  const images = [await b.upload(png(4, 4))];
  expect((await b.send({ message: "Look", images, key: key(1) }, b.base, {})).status).toBe(400);
  expect((await b.send({ message: "Look", images })).status).toBe(400);
  expect((await b.send({ message: "Look", images: "img", key: key(1) })).status).toBe(400);
  expect((await b.send({ message: "Look", images, host: "office", key: key(1) }, b.scoped)).status).toBe(400);
  expect(b.sent).toHaveLength(0);
});

test("a machine on the restricted listener can open what was sent to it, and nothing else", async () => {
  const b = board();
  b.join("office", [b.thread("office", "b", 5)]);
  const [mine, theirs] = [await b.upload(png(5, 5)), await b.upload(png(6, 6))];
  await b.send({ message: "Private", images: [mine], key: key(1) });
  await b.send({ message: "Look", images: [theirs], host: "office", threadId: "b", key: key(2) });
  const link = b.sent[1]!.message!.split("\n").at(-1)!;
  expect(link).toBe(`${b.scoped}/api/images/${theirs}.png`);
  expect((await fetch(link)).status).toBe(200);
  expect((await fetch(`${b.scoped}/api/images/${mine}.png`)).status).toBe(404);
});

test("a photo loses where it was taken, and an older app can still call it what it was", async () => {
  const b = board();
  const photo = new Uint8Array(readFileSync(new URL("./pictures/photo.jpg", import.meta.url)));
  expect(await b.upload(photo)).toBe(clean["photo.jpg"]);
  // The name an app gives it that sent it as it was
  expect((await b.send({ images: [imageId(photo)], key: key(1) })).status).toBe(200);
  const link = `${BOARD}/api/images/${clean["photo.jpg"]}.jpg`;
  expect(b.sent[0]!.message).toBe(`A picture, to download and look at:\n${link}`);
  const got = Buffer.from(await (await fetch(link.replace(BOARD, b.base))).arrayBuffer());
  expect(imageId(got)).toBe(clean["photo.jpg"]);
  expect(got.includes("SECRET")).toBe(false);
  expect(b.db.getImage(imageId(photo))).toBeNull();

  // The older name goes when the picture does
  b.db.pruneOldImages(30, 24, new Date(Date.now() + 40 * 24 * 3_600_000));
  expect(b.db.db.query("SELECT count(*) AS n FROM image_names").get()).toEqual({ n: 0 });
});

test("a damaged picture is turned down and not kept", async () => {
  const b = board();
  const body = readFileSync(new URL("./pictures/screenshot.png", import.meta.url)).subarray(0, 200);
  const res = await fetch(`${b.base}/api/images`, { method: "POST", body, headers: { origin: b.base } });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toStartWith("That picture is damaged");
  expect(b.db.db.query("SELECT count(*) AS n FROM images").get()).toEqual({ n: 0 });
});
