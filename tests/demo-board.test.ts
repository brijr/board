import { afterEach, describe, expect, test } from "bun:test";
import { arrivals, publicPosts, reactions } from "../demo/public";
import { MOST_BYTES, ROUND_MS, Visit } from "../demo/visit";
import { drawPictures } from "../scripts/build-demo";
import type { BoardState, SendTo } from "../src/shared/types";

const url = "https://demo.board.example";
const { pictures } = drawPictures();
const visits: Visit[] = [];
afterEach(() => visits.splice(0).forEach((visit) => visit.stop()));

/** A board of one's own, on which a second takes 10 milliseconds. */
function visit(saved?: Uint8Array, since = Date.now()) {
  const v = new Visit({ url, since, pictures, saved, second: 10 });
  visits.push(v);
  const call = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
    v.handle(
      new Request(url + path, {
        method,
        headers: { ...(method !== "GET" && { origin: url }), ...headers },
        body: body === undefined || body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body),
      })
    );
  const state = async () => (await (await call("/api/state")).json()) as BoardState;
  const answer = (id: string, message: string) =>
    call(`/api/posts/${id}/replies`, "POST", { message, author: "you", source: "human", resolve: true });
  return { v, call, state, answer };
}
const waits = ({ needsYou, todos }: BoardState) => [...needsYou.map((i) => i.id), ...todos.map((p) => p.id)];
const told = async (ask: () => boolean) => {
  for (let i = 0; i < 200 && !ask(); i++) await Bun.sleep(5);
  expect(ask()).toBe(true);
};

describe("the board that anybody can try", () => {
  test("is a board like any other, says that it is a demo, and holds nothing of the real world", async () => {
    const { state } = visit();
    const now = await state();
    expect(now.demo).toBe(true);
    expect(now.boardUrl).toBe(url);
    expect(now.needsYou.length).toBeGreaterThan(3);
    expect(now.stream.length).toBeGreaterThan(10);
    const links = JSON.stringify([publicPosts, arrivals, reactions]).match(/https?:\/\/[^"\s)]+/g) ?? [];
    expect(links.filter((link) => !/^https:\/\/((\w+\.)*example\.com|github\.com\/example)(\/|$)/.test(link))).toEqual([]);
  });

  test("what one visitor does, another never sees", async () => {
    const [one, two] = [visit(), visit()];
    const before = waits(await two.state());
    await one.call("/api/tasks", "POST", { title: "Only mine" });
    await one.answer((await one.state()).needsYou[0]!.id.replace("post:", ""), "Whatever I like");
    expect(JSON.stringify(await one.state())).toContain("Only mine");
    expect(JSON.stringify(await two.state())).not.toContain("Only mine");
    expect(waits(await two.state())).toEqual(before);
  });

  const answers = reactions.flatMap(({ about, answers }) => Object.keys(answers).map((answer) => [about, answer] as const));
  test.each(answers)("%s… %s: its agent does something about it, and nothing else goes away", async (about, answer) => {
    const board = visit();
    const find = () => board.v.hub.db.listPosts({ limit: 500 }).find((p) => p.message.startsWith(about) && !p.resolvedAt);
    // Some only come in while somebody looks
    if (!find()) board.v.welcome();
    await told(() => find() !== undefined && !board.v.isBusy);
    const { id } = find()!;
    const before = waits(await board.state());
    expect((await board.answer(id, answer)).status).toBe(201);
    const says = reactions.find((r) => r.about === about)!.answers[answer]!.message;
    await told(() => board.v.hub.getState().stream.some((p) => p.message === says));
    const gone = before.filter((other) => !waits(board.v.hub.getState()).includes(other));
    expect(gone.map((other) => other.replace("post:", ""))).toEqual([id]);
  });

  test("goes on where it was within the hour, also after it was put away", async () => {
    const first = visit();
    await first.call("/api/tasks", "POST", { title: "Still here" });
    await told(() => !first.v.isBusy);
    expect(first.v.changed).toBe(true);
    const second = visit(first.v.save());
    expect(JSON.stringify(await second.state())).toContain("Still here");
    expect(second.v.isBusy).toBe(false);
    expect(ROUND_MS).toBe(3_600_000);
  });

  test("nothing in it can be used to reach or bother anybody", async () => {
    const { call, v } = visit();
    const refused = [
      ["/api/hooks", "GET"], ["/api/hooks", "POST"], ["/api/access/invite", "POST"], ["/api/nodes/sync", "POST"], ["/api/t3/signin", "GET"],
      ["/api/push/subscription", "POST"], ["/api/push/test", "POST"], ["/mcp", "POST"], ["/api/anything-new", "GET"],
    ] as const;
    for (const [path, method] of refused) {
      const res = await call(path, method, method === "POST" ? {} : undefined);
      expect([path, res.status]).toEqual([path, 403]);
      expect(((await res.json()) as { error: string }).error).toContain("Board of your own");
    }
    await call("/api/posts", "POST", { agent: "you", state: "note", message: "Hi", callbackUrl: "https://example.com/x", callbackSecret: "s" });
    expect(JSON.stringify(v.hub.db.listPosts({ limit: 1 }))).not.toContain("example.com/x");
  });

  test("knows no devices, and nothing waits for one", async () => {
    const { call, state, answer, v } = visit();
    for (const path of ["/api/devices", "/api/previews"]) expect((await call(path)).status).toBe(403);
    for (const path of ["ask", "answer", "allow", "check", "remove"]) expect((await call(`/api/devices/${path}`, "POST", {})).status).toBe(403);
    // On a board of your own a browser that isn't yet yours is asked first
    const always = await call("/api/always-yes", "POST", { repo: "storefront", kind: "merge", on: true });
    expect([always.status, (await state()).alwaysYes?.length]).toEqual([200, 1]);
    await answer((await state()).needsYou[0]!.id.replace("post:", ""), "Whatever I like");
    const now = await state();
    expect(now.confirm).toBeUndefined();
    expect(JSON.stringify([now, v.hub.db.listPosts({ limit: 500 })])).not.toMatch(/unknownDevice|heldPreviews|not yours|device of yours/i);
  });

  test("takes nothing from another site or a script, nothing long, and only so much", async () => {
    const { call } = visit();
    const task = { title: "x" };
    expect((await call("/api/tasks", "POST", task, { origin: "https://elsewhere.example" })).status).toBe(403);
    expect((await call("/api/tasks", "POST", task, { origin: "" })).status).toBe(403);
    expect((await call("/api/tasks", "POST", { ...task, instructions: "y".repeat(MOST_BYTES) })).status).toBe(413);
    const all = [];
    for (let i = 0; i < 405; i++) all.push((await call("/api/tasks", "DELETE")).status, (await call("/api/tasks/none", "DELETE")).status);
    expect(all.at(-1)).toBe(429);
  });

  test("a picture is looked at and forgotten", async () => {
    const { call, v } = visit();
    const { files } = drawPictures();
    const mine = new Uint8Array([...[...files.values()][0]!, 7, 7, 7]);
    const made = (await (await call("/api/images", "POST", mine)).json()) as { id: string; width: number };
    expect(made.width).toBeGreaterThan(0);
    const kept = v.hub.db.db.query("SELECT length(data) AS bytes FROM images WHERE id = ?1").get(made.id);
    expect(kept).toEqual({ bytes: 0 });
    expect((await call(`/api/images/${made.id}`)).status).toBe(403);
  });

  test("a large picture goes to an agent by the name of all of it, though only its start gets here", async () => {
    const { call } = visit();
    const start = [...drawPictures().files.values()][0]!.slice(0, 200);
    const name = "img_0123456789abcdef0123";
    expect((await call("/api/images", "POST", start, { "x-picture": name })).status).toBe(201);
    const { threads } = (await (await call("/api/t3/threads")).json()) as { threads: SendTo[] };
    const send = (id: string, key: string) =>
      call("/api/t3/action", "POST", { action: "send", host: threads[0]!.host, threadId: threads[0]!.id, images: [id], key });
    expect((await send(name, "k3y000000000000000001")).status).toBe(200);
    expect((await send("img_00000000000000000000", "k3y000000000000000002")).status).toBe(400);
  });
});
