import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import "./loopback";
import { startBoardServer } from "../src/server";
import { BoardDb } from "../src/server/db";
import { DONE, NOT_DONE, YOU_DO_IT } from "../src/shared/tasks";
import type { BoardState, Post, T3ActionRequest } from "../src/shared/types";

const GRACE = 30;
const SECRET = "Buy the ring";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

let keys = 0;
/** What a browser calls one tap. */
const newKey = () => `k${String(++keys).padStart(20, "0")}`;

type Res = { status: number; body: any };

function start(extra: Partial<Parameters<typeof startBoardServer>[0]> = {}) {
  const running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio", deliveryGraceMs: GRACE, ...extra });
  cleanups.push(running.stop);
  const { hub, db } = running;
  const base = `http://127.0.0.1:${running.server.port}`;
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
    const res = await fetch(url.startsWith("http") ? url : base + url, {
      method,
      headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : text };
  };
  const human = (method: string, url: string, body?: unknown) => call(method, url, body, { origin: base });
  const sent: T3ActionRequest[] = [];
  hub.runT3Action = async (req) => (sent.push(req), { ok: true });
  hub.syncT3Node({
    host: "studio", t3Url: null, relayUrl: null, projects: [], workflowQuestions: [],
    threads: [{
      id: "t1", host: "studio", t3Url: null, projectId: "p", projectTitle: "shop", title: "t1", provider: "claude",
      branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "idle",
      latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [],
    }],
  });
  const mcp = async (name: string, args: Record<string, unknown>, at = base) => {
    const res = await call("POST", `${at}/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return { text: res.body.result.content[0].text as string, isError: Boolean(res.body.result.isError) };
  };
  return {
    ...running, base, call, human, sent, mcp,
    add: (title = SECRET, key = newKey(), extra: Record<string, unknown> = {}) => human("POST", "/api/tasks", { title, key, ...extra }),
    agentAdds: (extra: Record<string, unknown> = {}) =>
      call("POST", "/api/tasks", { agent: "shop-lead", repo: "shop", host: "studio", threadId: "t1", title: "Sign the lease", ...extra }),
    check: (id: string, key = newKey()) =>
      human("POST", `/api/posts/${id}/replies`, { message: DONE, author: "you", source: "human", resolve: true, key }),
    reopen: (id: string, key = newKey()) => human("POST", `/api/tasks/${id}/reopen`, { key }),
    post: (id: string) => db.getPost(id) as Post,
    open: () => hub.getState().todos.map((p) => p.message),
    done: () => hub.getState().doneTasks!.map((p) => p.message),
  };
}

const told = (req: T3ActionRequest) => [...req.message!.matchAll(/^Reply: (.*)$/gm)].map((m) => m[1]);

describe("adding", () => {
  test("the human writes one down, and the same one sent twice is there once", async () => {
    const b = start();
    const key = newKey();
    const [first, again] = await Promise.all([b.add(SECRET, key), b.add(SECRET, key)]);
    expect([first.status, again.status].sort()).toEqual([200, 201]);
    expect(first.body.id).toBe(again.body.id);
    expect(b.open()).toEqual([SECRET]);
    expect(b.hub.getState().todos[0]).toMatchObject({ agent: "you", source: "human" });
    expect((await b.human("GET", `/api/sent/${key}`)).body).toEqual({ sent: true });
    // The same words again on purpose are another one
    await b.add(SECRET);
    expect(b.open()).toEqual([SECRET, SECRET]);
    // One that is sent again after it was deleted stays gone
    await b.human("DELETE", `/api/tasks/${first.body.id}`, { key: newKey() });
    expect((await b.add(SECRET, key)).status).toBe(200);
    expect(b.open()).toEqual([SECRET]);
    expect((await b.add("   ")).status).toBe(400);
  });

  test("an agent adds one with its name, and it neither buzzes nor turns up in the feed", async () => {
    const b = start();
    const alerts: unknown[] = [];
    b.hub.subscribe((ev) => ev.type === "needs_you" && alerts.push(ev.data));
    const { status, body } = await b.agentAdds({ links: ["https://example.com/lease"], instructions: "Page 3 needs initials." });
    expect(status).toBe(201);
    expect(body).toMatchObject({ title: "Sign the lease", links: [{ url: "https://example.com/lease", name: null }], instructions: "Page 3 needs initials.", status: "open" });
    const state = b.hub.getState();
    expect(state.todos).toMatchObject([{ agent: "shop-lead", message: "Sign the lease", actionUrl: "https://example.com/lease", threadId: "t1" }]);
    expect([alerts.length, state.needsYou.length, state.stream.length]).toEqual([0, 0, 0]);
    expect((await b.call("GET", "/api/posts")).body.posts).toEqual([]);
    expect((await b.call("GET", "/api/push/waiting")).body).toMatchObject({ questions: [] });

    // Asked again by one that forgot, it is still there once
    const twice = await b.agentAdds();
    expect(twice).toMatchObject({ status: 200, body: { id: body.id, hints: [expect.stringContaining("already")] } });
    expect(b.open()).toHaveLength(1);
    // Somebody else may need the same thing
    await b.agentAdds({ agent: "docs-lead" });
    expect(b.open()).toHaveLength(2);

    expect((await b.agentAdds({ title: undefined })).body.error).toContain("`title` is required");
    expect((await b.agentAdds({ title: "x", links: ["not a link"] })).body.error).toContain("isn't a link the board can open");
    expect((await b.agentAdds({ title: "x", due: "Friday" })).body.error).toContain("unknown field `due`");
  });

  test("nobody but the human, on the board itself, can add one as the human", async () => {
    const b = start();
    for (const agent of ["you", "You", " YOU "]) {
      expect((await b.agentAdds({ agent })).status).toBe(403);
      expect((await b.call("POST", "/api/posts", { agent, source: "human", state: "todo", message: "x" })).status).toBe(403);
      expect(await b.mcp("board_task", { agent, title: "x" })).toMatchObject({ isError: true });
      expect(await b.mcp("board_post", { agent, state: "todo", message: "x" })).toMatchObject({ isError: true });
    }
    expect(b.open()).toEqual([]);
  });

  test("an agent that adds one is handed what it hadn't heard yet", async () => {
    const b = start();
    const first = (await b.agentAdds({ threadId: undefined })).body.id;
    await Bun.sleep(2);
    await b.human("POST", `/api/posts/${first}/resolve`);
    const { body } = await b.agentAdds({ title: "Renew the domain", threadId: undefined });
    expect(body.answers).toMatchObject([{ postId: first }]);
  });
});

describe("a todo from an agent that doesn't know the new tool", () => {
  test("is a task without choices, and a question on a card with them", async () => {
    const b = start();
    const post = (message: string, extra = {}) =>
      b.call("POST", "/api/posts", { agent: "shop-lead", host: "studio", repo: "shop", state: "todo", message, ...extra });
    expect((await post("Send the photos")).status).toBe(201);
    await b.mcp("board_post", { agent: "shop-lead", host: "studio", repo: "shop", state: "todo", message: "Which domain?", choices: ["One", "Two"] });
    const { todos } = b.hub.getState();
    expect(todos.map((p) => [p.message, Boolean(p.deferred)])).toEqual([["Which domain?", true], ["Send the photos", false]]);
    // Done, only the task is in the list of those
    for (const p of todos) await b.check(p.id);
    expect(b.done()).toEqual(["Send the photos"]);
    expect(b.hub.getState().stream.filter((p) => p.agent !== "Board").map((p) => p.message)).toEqual(["Which domain?"]);
    const feed = (await b.call("GET", "/api/posts?kind=answered")).body.posts;
    expect(feed.map((p: Post) => p.message)).toEqual(["Which domain?"]);
    // Looked for by name it is found
    expect((await b.call("GET", "/api/search?q=photos")).body.posts).toHaveLength(1);
  });

  test("a question saved for later stays a question, with choices or not", async () => {
    const b = start();
    const ask = (extra = {}) => b.hub.createPost({ agent: "shop-lead", host: "studio", repo: "shop", state: "needs-you", message: "Which plan?", ...extra }).id;
    for (const id of [ask(), ask({ choices: ["Small", "Large"] })]) {
      await b.human("POST", `/api/posts/${id}/todo`);
      expect(b.post(id)).toMatchObject({ state: "todo", deferred: true });
      // Nor is it one of its tasks
      expect((await b.call("GET", "/api/tasks?agent=shop-lead")).body.tasks).toEqual([]);
      expect((await b.call("POST", `/api/tasks/${id}/withdraw`, { agent: "shop-lead" })).status).toBe(404);
    }
  });

  test("a database from before has them in the list when it is opened, and today's version still opens it", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "board-tasks-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "board.sqlite");
    const old = new BoardDb(file);
    const columns = () => (old.db.query("PRAGMA table_info(posts)").all() as { name: string }[]).map((c) => c.name);
    const make = (message: string, extra = {}) => old.createPost({ agent: "shop-lead", state: "todo", message, ...extra }, "studio").id;
    make("Open");
    make("Which one?", { choices: ["A", "B"] });
    old.resolvePost(make("Done"), "you");
    old.resolvePost(make("Taken back"), "shop-lead");
    const answered = make("Answered in words");
    old.createReply({ postId: answered, author: "you", source: "human", message: "It is in the post", resolve: true });
    // Nothing about tasks needs a column that wasn't there
    expect(columns()).toContain("deferred_at");
    old.db.close();

    const db = new BoardDb(file);
    expect(db.listOpenTodos().map((p) => [p.message, Boolean(p.deferred)])).toEqual([["Which one?", true], ["Open", false]]);
    expect(db.listDoneTasks(10).map((p) => p.message).sort()).toEqual(["Answered in words", "Done"]);
    db.db.close();
  });
});

describe("checking off", () => {
  test("its agent is told once, by the time that is sent and not before", async () => {
    const b = start();
    const { id } = (await b.agentAdds()).body;
    const key = newKey();
    await Promise.all([b.check(id, key), b.check(id, key)]);
    await Bun.sleep(GRACE * 4);
    await b.check(id, key);
    await Bun.sleep(GRACE * 4);
    expect(b.sent.map(told)).toEqual([[DONE]]);
    expect(b.sent[0]!.message).toContain("They did it, so this is finished.");
    expect([b.open(), b.done()]).toEqual([[], ["Sign the lease"]]);
  });

  test("several at once all count, and each agent hears of its own", async () => {
    const b = start();
    const ids = [];
    for (const title of ["One", "Two", "Three"]) ids.push((await b.agentAdds({ title })).body.id);
    await Promise.all(ids.map((id) => b.check(id)));
    await Bun.sleep(GRACE * 6);
    expect(b.done().sort()).toEqual(["One", "Three", "Two"]);
    expect(b.sent.map((s) => /^Your task: (.*)$/m.exec(s.message!)![1]).sort()).toEqual(["One", "Three", "Two"]);
  });

  test("on two devices at once comes to the same, and what they wrote on the other one is no reason to refuse it", async () => {
    const b = start();
    const { id } = (await b.agentAdds()).body;
    const seen = { open: true, replies: [] };
    const check = (more = {}) =>
      b.human("POST", `/api/posts/${id}/replies`, { message: DONE, author: "you", source: "human", resolve: true, key: newKey(), seen, ...more });
    expect((await check({ message: "Which page?", resolve: false })).status).toBe(201);
    // Anything else would have been written without knowing of that
    expect((await check({ message: "Page 3?", resolve: false })).status).toBe(409);
    expect((await check()).status).toBe(201);
    expect((await check()).status).toBe(200);
    await Bun.sleep(GRACE * 4);
    expect(b.sent.flatMap(told).filter((text) => text === DONE)).toHaveLength(1);
    // One it took back itself meanwhile isn't theirs to finish
    const other = (await b.agentAdds({ title: "Pay the invoice" })).body.id;
    await b.call("POST", `/api/tasks/${other}/withdraw`, { agent: "shop-lead" });
    expect((await b.human("POST", `/api/posts/${other}/replies`, { message: DONE, author: "you", source: "human", resolve: true, key: newKey(), seen })).status).toBe(409);
  });

  test("one checked off on a phone without a connection stays open when it was put back since", async () => {
    const b = start();
    const { id } = (await b.agentAdds()).body;
    const late = (seen: string[]) =>
      b.human("POST", `/api/posts/${id}/replies`, { message: DONE, author: "you", source: "human", resolve: true, key: newKey(), seen: { open: true, replies: seen } });
    await b.check(id);
    const back = newKey();
    await b.reopen(id, back);
    const refused = { status: 409, body: { error: `You already wrote “${NOT_DONE}”.` } };
    expect(await late([])).toMatchObject(refused);
    // What they wrote after that is no sign that it was done
    await b.human("POST", `/api/posts/${id}/replies`, { message: "On Friday", author: "you", source: "human", key: newKey() });
    expect((await late([])).status).toBe(409);
    expect(b.open()).toEqual(["Sign the lease"]);
    // This one knew that it was put back
    expect((await late([`rep_${back}`])).status).toBe(201);
    expect(b.open()).toEqual([]);
  });

  test("putting it back tells its agent so, once, and it can be done again", async () => {
    const b = start();
    const { id } = (await b.agentAdds()).body;
    await b.check(id);
    await Bun.sleep(GRACE * 4);
    const key = newKey();
    expect((await b.reopen(id, key)).status).toBe(200);
    await Bun.sleep(GRACE * 4);
    await b.reopen(id, key);
    // Already open, there is nothing to say
    await b.reopen(id);
    await Bun.sleep(GRACE * 4);
    expect(b.sent.map(told)).toEqual([[DONE], [NOT_DONE]]);
    expect(b.sent[1]!.message).toContain("it isn't done yet");
    expect([b.open(), b.done()]).toEqual([["Sign the lease"], []]);
    expect(b.post(id)).toMatchObject({ resolvedAt: null, resolvedBy: null });
    await b.check(id);
    await Bun.sleep(GRACE * 4);
    expect(b.sent.map(told)).toEqual([[DONE], [NOT_DONE], [DONE]]);
  });

  test("taking back \"You do it\" takes back the OK that was in it", async () => {
    const b = start();
    const { id } = (await b.agentAdds()).body;
    await b.human("POST", `/api/posts/${id}/replies`, { message: YOU_DO_IT, author: "you", source: "human", resolve: true, key: newKey() });
    expect(b.done()).toEqual(["Sign the lease"]);
    await b.reopen(id);
    await Bun.sleep(GRACE * 4);
    expect(b.sent.at(-1)!.message).toContain("They will do it themselves, and there is nothing for you to do.");
  });

  test("on the human's own there is nobody to tell", async () => {
    const b = start();
    const { id } = (await b.add()).body;
    await b.check(id);
    expect([b.open(), b.done()]).toEqual([[], [SECRET]]);
    await b.reopen(id);
    expect([b.open(), b.done()]).toEqual([[SECRET], []]);
    await Bun.sleep(GRACE * 4);
    expect(b.sent).toEqual([]);
    expect(b.post(id).pickup).toBeNull();
  });

  test("an agent without a thread hears it from its web hook, or the next time it reads", async () => {
    const b = start();
    const got: any[] = [];
    const receiver = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => (got.push(await req.json()), new Response("ok")) });
    cleanups.push(() => void receiver.stop(true));
    const hooked = (await b.agentAdds({ threadId: undefined, callbackUrl: `http://127.0.0.1:${receiver.port}/` })).body.id;
    await b.check(hooked);
    for (const end = Date.now() + 3000; got.length === 0 && Date.now() < end; ) await Bun.sleep(5);
    await Bun.sleep(GRACE * 4);
    expect(got).toMatchObject([{ event: "todo_done", agent: "shop-lead", post: { id: hooked } }]);

    const reads = (await b.agentAdds({ agent: "docs-lead", title: "Pay the invoice", threadId: undefined })).body.id;
    await b.check(reads);
    const read = async () => (await b.mcp("board_read", { for: "docs-lead", repo: "shop" })).text;
    expect(await read()).toMatch(/Your task for the human .*: Pay the invoice [^]*They did it, so this is finished\./);
    expect(await read()).toContain("no new answers");
    // Its list says so too, and that counts as having heard
    const listed = (await b.agentAdds({ agent: "ops-lead", title: "Pay the invoice", threadId: undefined })).body.id;
    await b.check(listed);
    const { tasks } = (await b.call("GET", "/api/tasks?agent=ops-lead")).body;
    expect(tasks).toMatchObject([{ id: listed, status: "done", meaning: "They did it, so this is finished." }]);
    expect(b.post(listed).pickup).toBe("picked-up");
  });

  test("one its agent took back meanwhile stays taken back", async () => {
    const b = start();
    const { id } = (await b.agentAdds()).body;
    await b.call("POST", `/api/tasks/${id}/withdraw`, { agent: "shop-lead" });
    const res = await b.human("POST", `/api/posts/${id}/replies`, {
      message: DONE, author: "you", source: "human", resolve: true, key: newKey(), seen: { replies: [], open: true },
    });
    expect(res).toMatchObject({ status: 409, body: { error: "Its agent already took this task back." } });
    expect([b.open(), b.done()]).toEqual([[], []]);
  });
});

describe("the human's own list", () => {
  test("only they can change and delete what is on it, once for each tap", async () => {
    const b = start();
    const { id } = (await b.add()).body;
    const theirs = (await b.agentAdds()).body.id;
    const key = newKey();
    const edit = () => b.human("PATCH", `/api/tasks/${id}`, { title: "Buy two rings", key });
    expect((await edit()).status).toBe(200);
    await b.human("PATCH", `/api/tasks/${id}`, { title: "Buy three rings", key: newKey() });
    // Late, from a phone that never heard back
    expect((await edit()).status).toBe(200);
    expect(b.post(id).message).toBe("Buy three rings");

    for (const [method, body] of [["PATCH", { title: "Mine now", key: newKey() }], ["DELETE", { key: newKey() }]] as const) {
      for (const target of [id, theirs]) expect((await b.call(method, `/api/tasks/${target}`, body)).status).toBe(403);
      expect((await b.human(method, `/api/tasks/${theirs}`, body)).status).toBe(409);
    }
    expect((await b.call("POST", `/api/tasks/${id}/reopen`, { key: newKey() })).status).toBe(403);

    const gone = newKey();
    expect((await b.human("DELETE", `/api/tasks/${id}`, { key: gone })).status).toBe(200);
    expect((await b.human("DELETE", `/api/tasks/${id}`, { key: gone })).status).toBe(200);
    expect((await b.human("GET", `/api/sent/${gone}`)).body).toEqual({ sent: true });
    expect(b.db.getPost(id)).toBeNull();
    expect((await b.human("PATCH", `/api/tasks/${id}`, { title: "x", key: newKey() })).status).toBe(404);
    expect(b.open()).toEqual(["Sign the lease"]);
  });

  test("is not for agents: not to read, list, check off, close or write on", async () => {
    const b = start();
    const { id } = (await b.add()).body;
    const replies = `/api/posts/${id}/replies`;
    expect((await b.call("POST", replies, { message: DONE, author: "you", source: "human", resolve: true })).status).toBe(404);
    expect((await b.call("POST", replies, { message: "Did it", author: "you" })).status).toBe(404);
    expect((await b.call("POST", `/api/posts/${id}/resolve`, { author: "you" })).status).toBe(404);
    for (const how of ["done", "withdraw"]) {
      expect((await b.call("POST", `/api/tasks/${id}/${how}`, { agent: "shop-lead" })).status).toBe(404);
      expect((await b.call("POST", `/api/tasks/${id}/${how}`, { agent: "you" })).status).toBe(400);
      expect(await b.mcp("board_task", { action: how, agent: "you", task_id: id })).toMatchObject({ isError: true });
    }
    expect((await b.call("GET", "/api/tasks?agent=you")).status).toBe(400);
    for (const action of ["read", "resolve", "reply", "take"]) {
      const res = await b.mcp("board_reply", { post_id: id, action, author: "you", message: "x" });
      expect(res).toMatchObject({ isError: true, text: expect.stringContaining("not found") });
    }
    const reads = [
      ...(await Promise.all(["shop-lead", "you", "human"].map((who) => b.mcp("board_read", { for: who, full: true })))),
      await b.mcp("board_read", { decisions: true }),
      await b.mcp("board_task", { action: "list", agent: "you" }),
      await b.mcp("board_task", { action: "list", agent: "shop-lead" }),
    ].map((r) => r.text);
    for (const url of ["/api/read?for=you&full=1", "/api/inbox?for=you", "/api/decisions"]) reads.push(JSON.stringify((await b.call("GET", url)).body));
    expect(reads.filter((text) => text.includes(SECRET))).toEqual([]);
    expect(b.open()).toEqual([SECRET]);
  });
});

describe("an agent's own", () => {
  test("it can list them, finish them and take them back, by HTTP and by MCP", async () => {
    const b = start();
    const by = { agent: "shop-lead", repo: "shop", host: "studio" };
    const added = await b.mcp("board_task", { ...by, title: "Sign the lease", links: [{ url: "https://example.com/lease" }], thread_id: "t1" });
    expect(added.text).toContain("On their task list, with your name");
    const first = /post_\w+/.exec(added.text)![0];
    expect(b.post(first)).toMatchObject({ state: "todo", actionUrl: "https://example.com/lease", threadId: "t1", source: "mcp" });
    expect((await b.mcp("board_task", { ...by, title: "Sign the lease" })).text).toContain("on their list already");
    const second = (await b.agentAdds({ title: "Renew the domain" })).body.id;

    expect((await b.mcp("board_task", { action: "done", agent: "shop-lead", task_id: first })).text).toContain("is checked off");
    expect((await b.call("POST", `/api/tasks/${second}/withdraw`, { agent: "Shop-Lead" })).body.status).toBe("closed");
    // What it did is done. What it didn't need after all is just gone
    expect([b.open(), b.done()]).toEqual([[], ["Sign the lease"]]);
    const list = (await b.mcp("board_task", { agent: "shop-lead" })).text;
    expect(list).toContain("0 open, 2 closed");
    expect(list).toMatch(/\[closed .*Renew the domain[^]*\[done .*Sign the lease/);
    // Closing it again changes nothing, whoever was first
    expect((await b.mcp("board_task", { action: "withdraw", agent: "shop-lead", task_id: first })).text).toContain("was already done");
    expect(b.done()).toEqual(["Sign the lease"]);
    await Bun.sleep(GRACE * 3);
    expect(b.sent).toEqual([]);
    expect((await b.mcp("board_task", { action: "done", agent: "shop-lead" })).text).toContain("`task_id` is required");
  });

  test("it can't touch another agent's, by any way to close a post", async () => {
    const b = start();
    const { id } = (await b.agentAdds()).body;
    for (const how of ["done", "withdraw"]) {
      expect(await b.call("POST", `/api/tasks/${id}/${how}`, { agent: "docs-lead" })).toMatchObject({ status: 403, body: { error: expect.stringContaining("shop-lead's task") } });
      expect(await b.mcp("board_task", { action: how, agent: "docs-lead", task_id: id })).toMatchObject({ isError: true });
    }
    expect((await b.call("POST", `/api/posts/${id}/resolve`, { author: "docs-lead" })).status).toBe(403);
    expect((await b.call("POST", `/api/posts/${id}/resolve`, {})).body.error).toContain("say who you are");
    expect((await b.mcp("board_reply", { post_id: id, action: "resolve", author: "docs-lead" })).isError).toBe(true);
    await b.mcp("board_reply", { post_id: id, action: "resolve", author: "docs-lead", message: DONE });
    // Written as the human, but not on the board
    await b.call("POST", `/api/posts/${id}/replies`, { message: DONE, author: "you", source: "human", resolve: true });
    expect((await b.mcp("board_reply", { post_id: id, author: "docs-lead", message: "Looks done", resolve: true })).text).toContain("It stays open");
    expect((await b.call("GET", "/api/tasks?agent=docs-lead")).body.tasks).toEqual([]);
    expect(b.open()).toEqual(["Sign the lease"]);
    // The way it always closed its own still works
    expect((await b.call("POST", `/api/posts/${id}/resolve`, { author: "shop-lead" })).status).toBe(200);
    expect(b.open()).toEqual([]);
  });

  test("nobody closes a task by posting something in its place, unless it is their own", async () => {
    const b = start({ network: { port: 0, find: async () => ["127.0.0.1"], unnamed: true } });
    await b.network!.ready;
    const lan = b.network!.addresses()[0]!;
    const [one, two] = ["one", "two"].map((name) => ({ authorization: `Bearer ${b.access.add("agent", name).key}` }));
    const instead = (supersedes: string, agent: string) => ({ agent, state: "note", message: "Never mind", supersedes });

    // The human's own is as good as not there
    const own = (await b.add()).body.id;
    const missing = await b.call("POST", "/api/posts", instead("post_none", "you"));
    const refused = await b.call("POST", "/api/posts", instead(own, "you"));
    expect([refused.status, refused.body.error]).toEqual([400, missing.body.error.replace("post_none", own)]);
    expect(await b.mcp("board_post", instead(own, "you"))).toMatchObject({ isError: true, text: expect.stringContaining("to replace") });
    expect(b.open()).toEqual([SECRET]);

    // The same name with another key is somebody else
    const left = { agent: "shop-lead", state: "todo", message: "Sign the lease", host: "studio", replaceKey: "lease" };
    const { id } = (await b.call("POST", `${lan}/api/posts`, left, one)).body;
    expect(await b.call("POST", `${lan}/api/posts`, instead(id, "shop-lead"), two)).toMatchObject({ status: 403, body: { error: expect.stringContaining("shop-lead's task") } });
    const params = { name: "board_post", arguments: instead(id, "shop-lead") };
    const posted = await b.call("POST", `${lan}/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params }, two);
    expect(posted.body.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("shop-lead's task") }] });
    expect((await b.call("POST", `${lan}/api/posts`, { ...left, state: "note", message: "All fine" }, two)).status).toBe(201);
    expect(b.open()).toEqual(["Sign the lease", SECRET]);

    // Its own agent still can, in both ways
    const next = (await b.call("POST", `${lan}/api/posts`, { ...left, message: "Sign both leases" }, one)).body.id;
    expect(b.open()).toEqual(["Sign both leases", SECRET]);
    expect((await b.call("POST", `${lan}/api/posts`, instead(next, "shop-lead"), one)).status).toBe(201);
    expect(b.open()).toEqual([SECRET]);
  });

  test("a key has only what came in with it, whatever name another uses", async () => {
    const b = start({ network: { port: 0, find: async () => ["127.0.0.1"], unnamed: true } });
    await b.network!.ready;
    const lan = b.network!.addresses()[0]!;
    const as = (name: string) => ({ authorization: `Bearer ${b.access.add("agent", name).key}` });
    const [one, two] = [as("one"), as("two")];
    const own = (await b.add()).body.id;
    const add = (headers: Record<string, string>, extra = {}) => b.call("POST", `${lan}/api/tasks`, { agent: "shop-lead", title: "Sign the lease", ...extra }, headers);
    const { id } = (await add(one)).body;
    // The same words from somebody else are not the same task
    const other = (await add(two)).body.id;
    expect(other).not.toBe(id);
    expect((await add(one, { agent: "you" })).status).toBe(403);
    // Whoever says it is the human in a header is still an agent
    expect((await add({ ...one, origin: lan, "sec-fetch-site": "same-origin" }, { title: "x", agent: "you" })).status).toBe(403);
    expect((await add(one, { title: "x", callbackUrl: `${b.base}/api/t3/action` })).status).toBe(400);

    for (const how of ["done", "withdraw"]) {
      expect((await b.call("POST", `${lan}/api/tasks/${id}/${how}`, { agent: "shop-lead" }, two)).status).toBe(403);
    }
    expect((await b.call("POST", `${lan}/api/posts/${id}/resolve`, { author: "shop-lead" }, two)).status).toBe(403);
    await b.call("POST", `${lan}/api/posts/${id}/replies`, { author: "shop-lead", message: DONE, resolve: true }, two);
    expect(b.post(id).resolvedAt).toBeNull();
    const list = async (headers: Record<string, string>) => (await b.call("GET", `${lan}/api/tasks?agent=shop-lead`, undefined, headers)).body.tasks.map((t: { id: string }) => t.id);
    expect([await list(one), await list(two)]).toEqual([[id], [other]]);
    for (const [method, body] of [["PATCH", { title: "x", key: newKey() }], ["DELETE", { key: newKey() }]] as const) {
      expect((await b.call(method, `${lan}/api/tasks/${own}`, body, one)).status).toBe(403);
    }

    // And nowhere is there a sign of what is on the human's own list, open or done
    const look = async () => {
      const urls = ["/api/state", "/api/posts", "/api/search?q=ring", `/api/posts/${own}`, "/api/read?full=1&for=you", "/api/decisions", "/api/inbox?for=you", "/api/tasks?agent=shop-lead"];
      const texts = await Promise.all(urls.map(async (url) => JSON.stringify((await b.call("GET", lan + url, undefined, one)).body)));
      return [...texts, await streamed(`${lan}/api/events`, one, () => b.reopen(own))];
    };
    for (const text of await look()) expect(text).not.toContain(SECRET);
    await b.check(own);
    expect(b.done()).toEqual([SECRET]);
    for (const text of await look()) expect(text).not.toContain(SECRET);
    expect((await b.call("GET", "/api/state")).body.doneTasks).toHaveLength(0);
  });
});

/** What comes in on a stream while something happens. */
async function streamed(url: string, headers: Record<string, string>, during: () => Promise<unknown>): Promise<string> {
  const ctrl = new AbortController();
  const res = await fetch(url, { headers, signal: ctrl.signal });
  let got = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body!) got += decoder.decode(chunk as Uint8Array);
  })().catch(() => {});
  await during();
  await Bun.sleep(80);
  ctrl.abort();
  await reading;
  expect(got).toContain("event: state");
  return got;
}

test("a scoped board never shows or takes what is on the human's own list, and only its own agents' tasks", async () => {
  const b = start({
    scopedListeners: [{ name: "work", port: 0, hostname: "127.0.0.1", hosts: ["studio", "work-mac"], repos: ["shop"] }],
  });
  const work = `http://127.0.0.1:${b.scoped[0]!.server.port}`;
  // On a machine and in a repo it can see
  const own = (await b.human("POST", "/api/posts", { agent: "you", source: "human", state: "todo", host: "studio", repo: "shop", message: SECRET })).body.id;
  const elsewhere = (await b.agentAdds({ agent: "diary-lead", repo: "diary", host: "studio", title: "Secret diary", threadId: undefined })).body.id;
  const inside = (await b.call("POST", `${work}/api/tasks`, { agent: "work-lead", host: "work-mac", repo: "shop", title: "Sign the lease" })).body.id;
  expect(b.post(inside).scope).toBe("work");

  const reads = async () => {
    const urls = [
      "/api/state", "/api/posts", "/api/search?q=ring", "/api/search?q=secret", `/api/posts/${own}`, `/api/posts/${elsewhere}`, "/api/read?full=1", "/api/read?for=you&full=1",
      "/api/read?for=diary-lead&repo=diary", "/api/decisions", "/api/inbox?for=you", "/api/inbox?for=diary-lead", "/api/tasks?agent=diary-lead", "/api/tasks?agent=you",
    ];
    const texts = await Promise.all(urls.map(async (url) => JSON.stringify((await b.call("GET", work + url)).body)));
    for (const args of [{ for: "you", full: true }, { decisions: true }]) texts.push((await b.mcp("board_read", args, work)).text);
    for (const agent of ["you", "diary-lead"]) texts.push((await b.mcp("board_task", { action: "list", agent }, work)).text);
    for (const id of [own, elsewhere]) texts.push((await b.mcp("board_reply", { post_id: id }, work)).text);
    texts.push(await streamed(`${work}/api/events`, {}, () => Promise.all([b.check(own), b.check(elsewhere)])));
    texts.push(await streamed(`${work}/api/events`, {}, () => Promise.all([b.reopen(own), b.reopen(elsewhere), b.add(SECRET)])));
    return texts;
  };
  for (let round = 0; round < 2; round++) {
    for (const text of await reads()) expect(text).not.toMatch(/Buy the ring|Secret diary/);
    // Done as well as open
    await Promise.all([b.check(own), b.check(elsewhere)]);
  }
  await Promise.all([b.reopen(own), b.reopen(elsewhere)]);

  // Nor does it change anything there, as whoever it says it is
  const human = { origin: work, "sec-fetch-site": "same-origin" };
  for (const id of [own, elsewhere]) {
    for (const [method, url, body] of [
      ["POST", `/api/posts/${id}/replies`, { message: DONE, author: "you", resolve: true }],
      ["POST", `/api/posts/${id}/resolve`, { author: "diary-lead" }],
      ["POST", `/api/posts/${id}/todo`, {}],
      ["POST", `/api/posts/${id}/nudge`, {}],
      ["POST", `/api/tasks/${id}/done`, { agent: "diary-lead" }],
      ["POST", `/api/tasks/${id}/withdraw`, { agent: "diary-lead" }],
    ] as const) {
      expect([url, (await b.call(method, work + url, body, human)).status]).toEqual([url, 404]);
    }
    for (const [method, url, body] of [
      ["POST", `/api/tasks/${id}/reopen`, { key: newKey() }],
      ["PATCH", `/api/tasks/${id}`, { title: "x", key: newKey() }],
      ["DELETE", `/api/tasks/${id}`, { key: newKey() }],
    ] as const) {
      expect([url, (await b.call(method, work + url, body, human)).status]).toEqual([url, 403]);
    }
  }
  // Adding as the human is for the board itself, even from a browser
  expect((await b.call("POST", `${work}/api/tasks`, { title: "x", key: newKey() }, human)).status).toBe(400);
  expect((await b.call("POST", `${work}/api/tasks`, { title: "x", agent: "you" }, human)).status).toBe(403);
  expect((await b.call("POST", `${work}/api/tasks`, { title: "x", agent: "work-lead", host: "laptop" })).status).toBe(403);
  expect((await b.call("POST", `${work}/api/tasks`, { title: "x", agent: "work-lead", repo: "diary" })).status).toBe(403);
  expect(b.post(own)).toMatchObject({ message: SECRET, resolvedAt: null });
  expect(b.post(elsewhere)).toMatchObject({ message: "Secret diary", resolvedAt: null });

  // What came in there is on the human's list, and its agent hears from there
  expect(b.open()).toContain("Sign the lease");
  await b.check(inside);
  const state = (await b.call("GET", `${work}/api/state`)).body as BoardState;
  expect(state.doneTasks!.map((p) => p.id)).toEqual([inside]);
  expect((await b.mcp("board_task", { action: "list", agent: "work-lead" }, work)).text).toContain("They did it");
});

test("what agents are told to use is a question for a decision, and a task for something to do", async () => {
  const b = start();
  const init = await b.call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  const llms = (await b.call("GET", "/llms.txt")).body as string;
  expect(init.body.result.instructions).toContain("board_task");
  expect(init.body.result.instructions).toContain("To decide something is not a task: that is `board_ask`");
  for (const url of ["/api/tasks -H", "/api/tasks?agent=ops-agent", "/withdraw -H", "/done -H"]) expect(llms).toContain(url);
  expect(llms).toContain("board_task(title, agent, instructions?, links?)");
});
