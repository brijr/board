import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import "./loopback";
import { startBoardServer } from "../src/server";
import { BoardDb } from "../src/server/db";
import { ALWAYS_AUTHOR } from "../src/shared/always";
import { isUndelivered } from "../src/web/fold";
import type { AgentEvent, BoardState, Decision, Post, PostAnswer, T3ActionRequest } from "../src/shared/types";

const GRACE = 20;
/** Long enough for anything that was going to be sent. */
const QUIET = GRACE * 12;
const QUESTION = "Delete the old database?";
const NOT_A_YES = "this is not a yes: anything that needs their approval is still not approved";
const NOT_AGAIN = "Don't ask the same thing again unless something has changed.";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});
let keys = 0;
/** What a browser calls one tap. */
const newKey = () => `d${String(++keys).padStart(20, "0")}`;

type Json = Partial<Post> & { error?: string; delivering?: boolean; answers?: PostAnswer[]; hints?: string[]; decisions?: Decision[] };

function start(extra: Partial<Parameters<typeof startBoardServer>[0]> = {}) {
  const running = startBoardServer({
    port: 0, dbPath: ":memory:", hubHost: "studio", maintenance: false, deliveryGraceMs: GRACE, deliveryGaps: [GRACE],
    scopedListeners: [{ name: "work", port: 0, hosts: ["laptop"], repos: ["os"], url: "http://work.local" }], ...extra,
  });
  cleanups.push(running.stop);
  const { hub, db } = running;
  const base = `http://127.0.0.1:${running.server.port}`;
  const work = `http://127.0.0.1:${running.scoped[0]!.server.port}`;
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(url.startsWith("http") ? url : base + url, {
      method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, body: (text.startsWith("{") ? JSON.parse(text) : {}) as Json };
  };
  const mcp = async (name: string, args: Record<string, unknown>, at = base) => {
    const res = await call("POST", `${at}/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return (res.body as any).result.content[0].text as string;
  };
  const sent: Array<T3ActionRequest & { mode?: string }> = [];
  const t3 = { hold: null as Promise<void> | null };
  hub.runT3Action = async (req) => {
    if (req.action === "run") return { ok: true, output: { status: "completed", ranMs: 3000 } };
    sent.push(req);
    await t3.hold;
    return { ok: true, output: { threadId: req.threadId, runId: `r${sent.length}`, messageId: "m", delivery: "started" } };
  };
  const threads = (...ids: string[]) =>
    hub.syncT3Node({
      host: "studio", t3Url: null, relayUrl: null, projects: [], workflowQuestions: [],
      threads: ids.map((id) => ({
        id, host: "studio", t3Url: null, projectId: "p", projectTitle: "shop", title: id, provider: "claude",
        branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "idle" as const,
        latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [],
      })),
    });
  threads("t1");
  const ask = (more: object = {}) =>
    hub.createPost({ agent: "shop-lead", host: "studio", repo: "shop", state: "needs-you", message: QUESTION, choices: ["Delete it", "Keep it"], recommended: "Delete it", ...more } as never).id;
  const seen = { replies: [] as string[], open: true };
  const dismiss = (id: string, body: object = { key: newKey(), seen }, headers: Record<string, string> = { origin: base }, at = base) =>
    call("POST", `${at}/api/posts/${id}/dismiss`, body, headers);
  const answer = (id: string, message: string, more: object = {}) =>
    call("POST", `/api/posts/${id}/replies`, { message, author: "you", source: "human", resolve: true, key: newKey(), ...more }, { origin: base });
  const until = async (what: () => unknown, ms = 3000) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(5)) if (await what()) return;
    throw new Error(`Never happened: ${what}`);
  };
  /** Sends what waits for its time now. */
  const due = () => {
    db.db.exec("UPDATE deliveries SET next_at = 0 WHERE next_at IS NOT NULL");
    threads("t1");
  };
  return { ...running, base, work, call, mcp, sent, t3, threads, ask, seen, dismiss, answer, until, due, post: (id: string) => db.getPost(id)! };
}

/** Somebody's webhook. */
function receiver() {
  const got: any[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => (got.push(await req.json()), new Response("ok")) });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/hook`, got };
}

test("dismissing closes the question, and nothing about it can be read as an answer", async () => {
  const b = start();
  const id = b.ask();
  const res = await b.dismiss(id);
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ id, dismissed: true, resolvedBy: "you", replies: [], pickup: "waiting" });
  expect(res.body.resolvedAt).toBeTruthy();

  const state = (await (await fetch(`${b.base}/api/state`)).json()) as BoardState;
  expect(state.needsYou).toEqual([]);
  expect(state.stream.find((p) => p.id === id)).toMatchObject({ dismissed: true, replies: [] });
  // Its words aren't what somebody searching is after
  expect((await b.call("GET", "/api/search?q=without+an+answer")).text).not.toContain(id);
});

test("an agent in T3 is told once, in plain words, and the same tap sent again changes nothing", async () => {
  const b = start();
  const id = b.ask({ threadId: "t1" });
  const tap = { key: newKey(), seen: b.seen };
  expect((await b.dismiss(id, tap)).status).toBe(200);
  expect((await b.dismiss(id, tap)).body).toMatchObject({ dismissed: true });
  expect(((await (await fetch(`${b.base}/api/sent/${tap.key}`)).json()) as { sent: boolean }).sent).toBe(true);
  await b.until(() => b.sent.length > 0);
  await Bun.sleep(QUIET);

  expect(b.sent).toHaveLength(1);
  const { message, threadId } = b.sent[0]!;
  expect(threadId).toBe("t1");
  expect(message).toStartWith(`[Board reply to post:${id}] The human dismissed your question on Board.`);
  expect(message).toContain(`You asked: ${QUESTION}`);
  expect(message).toContain(NOT_A_YES);
  expect(message).toContain(NOT_AGAIN);
  expect(message).not.toMatch(/Answer:|answered your question|Delete it|Keep it/);

  // It has been told, so its next read and post don't tell it again
  expect(b.post(id).pickup).toBe("picked-up");
  expect(await b.mcp("board_read", { for: "shop-lead", repo: "shop" })).not.toContain("ANSWERS");
  const next = await b.call("POST", "/api/posts", { agent: "shop-lead", host: "studio", repo: "shop", threadId: "t1", state: "done", message: "Tidied up" });
  expect(next.body.answers).toBeUndefined();
});

test("a wait ends with it, over MCP and over HTTP, and nothing is sent as well", async () => {
  const b = start();
  const first = b.ask({ threadId: "t1" });
  const waiting = b.mcp("board_reply", { post_id: first, wait_seconds: 5 });
  await Bun.sleep(30);
  await b.dismiss(first);
  const said = await waiting;
  expect(said).toContain("[needs-you, dismissed]");
  expect(said).toContain(`The human dismissed this question. They didn't answer it, and ${NOT_A_YES}`);
  expect(said).toContain(NOT_AGAIN);
  expect(said).toContain("No need to wait any longer.");
  expect(said).not.toContain("Replies (");

  const second = b.ask({ threadId: "t1", message: "And the backups?" });
  const http = b.call("GET", `/api/posts/${second}?wait=5`);
  await Bun.sleep(30);
  await b.dismiss(second);
  expect((await http).body).toMatchObject({ dismissed: true, replies: [], resolvedBy: "you" });
  await Bun.sleep(QUIET);
  expect(b.sent).toEqual([]);
});

test("while it is on its way to T3, a read says so and no more", async () => {
  const b = start();
  const id = b.ask({ threadId: "t1" });
  let arrive = () => {};
  b.t3.hold = new Promise((resolve) => (arrive = resolve));
  await b.dismiss(id);
  await b.until(() => b.sent.length > 0);
  const read = await b.mcp("board_reply", { post_id: id });
  expect(read).toContain("is being delivered to your T3 thread");
  expect(read).not.toContain("dismissed");
  const http = await b.call("GET", `/api/posts/${id}`);
  expect(http.body).toMatchObject({ delivering: true, replies: [] });
  expect(http.body.dismissed).toBeUndefined();
  arrive();
  await b.until(() => b.post(id).pickup === "picked-up");
  expect(b.sent).toHaveLength(1);
});

test("an agent that wasn't there hears it on its next read, post or inbox check, once", async () => {
  const b = start();
  const read = b.ask();
  await b.dismiss(read);
  const board = await b.mcp("board_read", { for: "shop-lead", repo: "shop" });
  expect(board).toContain("The human dismissed this question.");
  expect(board).toContain(NOT_A_YES);
  expect(b.post(read).pickup).toBe("picked-up");
  // Later reads have it in one line, also for the others who might ask
  for (const who of ["shop-lead", "shop-helper"]) {
    const later = await b.mcp("board_read", { for: who, repo: "shop" });
    expect(later).not.toContain(NOT_A_YES);
    expect(later).toContain("The human dismissed this without answering. That is not a yes. Don't ask it again unless something has changed.");
  }

  const posted = b.ask({ message: "And the backups?" });
  await b.dismiss(posted);
  const next = await b.call("POST", "/api/posts", { agent: "shop-lead", host: "studio", repo: "shop", state: "working", message: "Going on" });
  expect(next.body.answers).toEqual([
    { postId: posted, question: "And the backups?", replies: [], dismissed: true, meaning: expect.stringContaining(NOT_A_YES) },
  ]);

  const inbox = b.ask({ message: "And the logs?" });
  await b.dismiss(inbox);
  const text = (await b.call("GET", "/api/inbox?for=shop-lead")).text;
  expect(text).toContain(NOT_A_YES);
  expect(text).not.toContain("Closed without a reply");
  expect((await b.call("GET", "/api/inbox?for=shop-lead")).status).toBe(204);
});

test("a webhook, a callback and the event stream get `dismissed` and no reply", async () => {
  const b = start();
  const hook = receiver();
  const callback = receiver();
  await b.call("POST", "/api/hooks", { agent: "shop-lead", url: hook.url });
  const events: AgentEvent[] = [];
  b.hub.subscribe((ev) => ev.type === "agent_event" && events.push(ev.data as AgentEvent));

  const one = b.ask();
  await b.dismiss(one);
  await b.until(() => hook.got.length > 0);
  const two = await b.call("POST", "/api/posts", { agent: "cron", state: "needs-you", message: "Run it again?", callbackUrl: callback.url });
  await b.dismiss(two.body.id!);
  await b.until(() => callback.got.length > 0);
  await Bun.sleep(QUIET);

  for (const [{ got }, id] of [[hook, one], [callback, two.body.id]] as const) {
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ event: "reply", dismissed: true, replies: [], post: { id } });
    expect(got[0]).not.toHaveProperty("reply");
    expect(got[0].text).toContain(NOT_A_YES);
  }
  expect(events.map((e) => [e.postId, e.event, e.dismissed, e.reply])).toEqual([
    [one, "reply", true, undefined],
    [two.body.id, "reply", true, undefined],
  ] as never);
});

test("a Rex pane is told in the same words", async () => {
  const b = start();
  const texts: string[] = [];
  b.hub.rex.register({ agent: "shop-lead", host: "studio", rexBlock: "block-A" }, (d) => {
    texts.push(d.text);
    queueMicrotask(() => b.hub.rex.acknowledge(d.postId, d.replyId, d.claim, true));
  });
  const id = b.ask({ rexBlock: "block-A" });
  await b.dismiss(id);
  await b.until(() => b.post(id).pickup === "picked-up");
  expect(texts).toHaveLength(1);
  expect(texts[0]).toContain("The human dismissed your question on Board.");
  expect(texts[0]).toContain(NOT_A_YES);
});

test("it is no decision and no standing yes", async () => {
  const b = start();
  const merge = { message: "Merge the header change?", choices: ["Merge", "Leave it open"], recommended: "Merge" };
  const no = b.ask(merge);
  await b.dismiss(no);
  const yes = b.ask({ message: "Rename the folder?" });
  await b.answer(yes, "Keep it");

  const { decisions } = (await b.call("GET", "/api/decisions?repo=shop")).body;
  expect(decisions!.map((d) => d.postId)).toEqual([yes]);
  const past = await b.mcp("board_read", { decisions: true, repo: "shop" });
  expect(past).toContain("Rename the folder?");
  expect(past).not.toContain("Merge the header change?");

  // The next one like it still asks
  expect(b.post(b.ask(merge)).resolvedAt).toBeNull();
  expect(b.db.listAlwaysYes()).toEqual([]);
  // And with a standing yes, one that was dismissed before that stays dismissed
  b.hub.setAlwaysYes("shop", "merge", true);
  expect(b.post(b.ask(merge)).resolvedBy).toBe(ALWAYS_AUTHOR);
  expect(b.post(no)).toMatchObject({ dismissed: true, replies: [] });
});

test("only the human can, on the board itself", async () => {
  const b = start();
  const id = b.ask({ threadId: "t1" });
  for (const res of [
    await b.dismiss(id, {}, {}),
    await b.dismiss(id, { author: "you", source: "human" }, {}),
    // A scoped board never has the human's word, not even from a browser
    await b.dismiss(id, {}, { origin: b.work }, b.work),
  ]) {
    expect(res.status).toBe(403);
    expect(res.body.error).toStartWith("Only the human can dismiss a question");
  }
  const mine = b.ask({ repo: "os", host: "laptop", scope: "work" });
  expect((await b.dismiss(mine, {}, { origin: b.work }, b.work)).status).toBe(403);
  expect(b.post(id).resolvedAt).toBeNull();
  expect(b.post(mine).resolvedAt).toBeNull();

  // What an agent closes or writes says so, whatever name it uses
  await b.call("POST", `/api/posts/${id}/resolve`, { author: "you", dismissed: true });
  expect(b.post(id).dismissed).toBeUndefined();
  const other = b.ask();
  await b.call("POST", `/api/posts/${other}/replies`, { message: "Dismissed", author: "you", dismissed: true });
  expect(b.post(other).dismissed).toBeUndefined();
  const made = await b.call("POST", "/api/posts", { agent: "x", state: "needs-you", message: "y", dismissed: true });
  expect(made.status).toBe(400);
});

test("a scoped board shows its own that were dismissed, and hears nothing of the others", async () => {
  const b = start();
  const seen: string[] = [];
  const stop = new AbortController();
  cleanups.push(() => stop.abort());
  const stream = await fetch(`${b.work}/api/events/agent?for=shop-lead`, { signal: stop.signal });
  void (async () => {
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done) return;
      seen.push(value!);
    }
  })();
  const theirs = b.ask({ repo: "os", host: "laptop", message: "Raise the limit?" });
  const private_ = b.ask({ message: "Something at home" });
  await b.dismiss(theirs);
  await b.dismiss(private_);
  await b.until(() => seen.join("").includes(theirs));
  await Bun.sleep(QUIET);
  expect(seen.join("")).not.toContain("Something at home");
  expect((await b.call("GET", `${b.work}/api/posts/${theirs}`)).body).toMatchObject({ dismissed: true, replies: [] });
  expect((await b.call("GET", `${b.work}/api/posts/${private_}`)).status).toBe(404);
  const read = await b.mcp("board_read", { for: "shop-lead" }, b.work);
  expect(read).toContain("Raise the limit?");
  expect(read).not.toContain("Something at home");
});

test("one that was answered or closed in the meantime stays as it is", async () => {
  const b = start();
  const answered = b.ask();
  await b.answer(answered, "Keep it");
  const late = await b.dismiss(answered);
  expect(late).toMatchObject({ status: 409, body: { error: "You already answered “Keep it”." } });
  expect(b.post(answered)).toMatchObject({ replies: [{ message: "Keep it" }] });
  expect(b.post(answered).dismissed).toBeUndefined();

  // Closed is what they wanted, so there is nothing to complain about
  const gone = b.ask();
  b.hub.resolvePost(gone, "shop-lead");
  expect((await b.dismiss(gone)).status).toBe(200);
  expect(b.post(gone)).toMatchObject({ resolvedBy: "shop-lead" });
  expect(b.post(gone).dismissed).toBeUndefined();

  // From two devices, it is dismissed once
  const twice = b.ask({ threadId: "t1" });
  await b.dismiss(twice);
  expect((await b.dismiss(twice)).status).toBe(200);
  await b.until(() => b.post(twice).pickup === "picked-up");
  await Bun.sleep(QUIET);
  expect(b.sent).toHaveLength(1);
  // And an answer that was on its way there comes too late
  expect((await b.answer(twice, "Delete it", { seen: b.seen })).body.error).toBe("You already dismissed this question.");
});

test("an answer after all takes its place", async () => {
  const b = start({ deliveryGraceMs: 60_000 });
  const id = b.ask({ threadId: "t1" });
  await b.dismiss(id);
  // Before anybody was told
  expect((await b.answer(id, "Keep it", { seen: { replies: [], open: false } })).status).toBe(201);
  expect(b.post(id)).toMatchObject({ replies: [{ message: "Keep it" }], pickup: "waiting" });
  expect(b.post(id).dismissed).toBeUndefined();
  b.due();
  await b.until(() => b.post(id).pickup === "picked-up");
  b.due();
  await Bun.sleep(QUIET);
  expect(b.sent).toHaveLength(1);
  expect(b.sent[0]!.message).toContain("Answer: Keep it");
  expect(b.sent[0]!.message).not.toContain("dismissed");
  expect((await b.call("GET", "/api/decisions")).body.decisions!.map((d) => d.postId)).toEqual([id]);
});

test("nobody else in the thread is woken, or told it was answered", async () => {
  const b = start();
  b.threads("t1", "t-api");
  b.db.createPost({ agent: "api-agent", host: "studio", repo: "shop", state: "done", message: "Hi", threadId: "t-api" }, "studio");
  const id = b.ask({ threadId: "t1" });
  await b.mcp("board_reply", { post_id: id, author: "api-agent", message: "Nothing uses it any more" });
  await b.until(() => b.sent.length > 0);
  b.sent.length = 0;

  await b.dismiss(id);
  await b.until(() => b.sent.length > 0);
  await Bun.sleep(QUIET);
  expect(b.sent.map((s) => s.threadId)).toEqual(["t1"]);
  expect(b.db.listDeliveries().filter((d) => d.wake)).toEqual([]);
  // What another agent wrote there is still no answer
  expect(b.post(id)).toMatchObject({ dismissed: true, replies: [{ author: "api-agent" }] });
  expect(await b.mcp("board_reply", { post_id: id })).toContain(NOT_A_YES);
});

test("what they saved for later can be dismissed too, and a task or a note can't", async () => {
  const b = start();
  const later = b.ask({ threadId: "t1" });
  await b.call("POST", `/api/posts/${later}/todo`, {}, { origin: b.base });
  const quiet = b.ask({ state: "todo" });
  for (const id of [later, quiet]) {
    expect((await b.dismiss(id)).body).toMatchObject({ dismissed: true, replies: [] });
  }
  await b.until(() => b.sent.length > 0);
  expect(b.sent[0]!.message).toContain("The human dismissed your question on Board.");
  expect(b.hub.getState().todos).toEqual([]);

  const task = b.ask({ state: "todo", choices: [], recommended: undefined, message: "Sign the lease" });
  const note = b.ask({ state: "note", message: "Moved the photos" });
  for (const id of [task, note]) expect((await b.dismiss(id)).status).toBe(409);
  expect(b.post(task).resolvedAt).toBeNull();
});

test("one saved for later that its agent never heard about is reported, like any other", async () => {
  const b = start();
  const ids = [b.ask(), b.ask()];
  await b.call("POST", `/api/posts/${ids[1]}/todo`, {}, { origin: b.base });
  for (const id of ids) await b.dismiss(id);
  const { undelivered } = b.hub.getState();
  expect(undelivered.map((p) => p.id).sort()).toEqual([...ids].sort());
  const soon = Date.now() + 20 * 60_000;
  expect(undelivered.map((p) => [isUndelivered(p), isUndelivered(p, soon)])).toEqual([[false, true], [false, true]]);
});

test("a board that was left open since before this closes a question the same way", async () => {
  const b = start();
  const id = b.ask({ threadId: "t1" });
  await b.call("POST", `/api/posts/${id}/resolve`, {}, { origin: b.base });
  expect(b.post(id)).toMatchObject({ dismissed: true });
  await b.until(() => b.sent.length > 0);
  expect(b.sent[0]!.message).toContain(NOT_A_YES);
});

test("a database from before this opens, and an older version still reads and writes it", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "board-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "board.sqlite");
  const old = new BoardDb(file);
  const ask = (db: BoardDb) => db.createPost({ agent: "shop-lead", state: "needs-you", message: QUESTION }, "studio").id;
  const before = ask(old);
  old.createReply({ postId: before, message: "Keep it", source: "human", author: "you" });
  old.db.exec("ALTER TABLE replies DROP COLUMN dismissed");
  old.close();

  const db = new BoardDb(file);
  expect(db.getPost(before)).toMatchObject({ replies: [{ message: "Keep it" }] });
  expect(db.getPost(before)!.dismissed).toBeUndefined();
  const id = ask(db);
  db.dismissPost(id, {});
  expect(db.getPost(id)).toMatchObject({ dismissed: true, replies: [] });
  // An older version writes replies without the column, and shows this one in words that are no yes
  const next = ask(db);
  db.db.query("INSERT INTO replies (id, post_id, created_at, author, source, message) VALUES ('rep_x', ?1, '2026-01-01T00:00:00Z', 'you', 'human', 'Go')").run(next);
  expect(db.getPost(next)!.replies).toHaveLength(1);
  expect((db.db.query("SELECT message FROM replies WHERE post_id = ?1").get(id) as { message: string }).message).toContain("This is not a yes");
  db.close();
});

test("agents can read what it means, over HTTP and MCP", async () => {
  const b = start();
  const docs = (await b.call("GET", "/llms.txt")).text;
  expect(docs).toContain('"dismissed" is true');
  expect(docs).toContain('"dismissed":true and no "reply"');
  const init = await b.call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  expect((init.body as any).result.instructions).toContain("dismiss a question without answering. That is not a yes");
});
