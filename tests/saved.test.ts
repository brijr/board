import { afterEach, describe, expect, test } from "bun:test";
import "./loopback";
import { startBoardServer } from "../src/server";
import type { AnswerTarget } from "../src/shared/answer";
import { DONE } from "../src/shared/tasks";
import type { BoardState, Post } from "../src/shared/types";
import { newSendKey, sendAnswer } from "../src/web/api";
import type { Outgoing } from "../src/web/drafts";
import type { Send } from "../src/web/hooks";
import { allNotices, dropNotice } from "../src/web/notices";
import { savedAs, savedTitle, toggleSaved } from "../src/web/saved";
import { checkId, taskList } from "../src/web/taskList";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const { id } of allNotices()) dropNotice(id);
});

type Answer = Parameters<Send>[0];

const titleOf = (message: string) => savedTitle({ message, agent: "shop-lead" });

describe("what a saved post is called", () => {
  test("is its first sentence, without markup", () => {
    expect(titleOf("**Saved cards** are live. You can now pay in one tap.")).toBe("Saved cards are live");
    expect(titleOf("Gallery is up\n\nIt has twelve pictures.")).toBe("Gallery is up");
    expect(titleOf("\n\nVersion 2.3 is out! Read `NOTES.md`.")).toBe("Version 2.3 is out!");
    // Too short to say what it is about
    expect(titleOf("Done. The new page is up. More soon.")).toBe("Done. The new page is up");
    expect(titleOf("Still thinking...")).toBe("Still thinking...");
  });

  test("is cut between words when that is long", () => {
    const title = titleOf("The new home screen is in the beta in light and dark and opens about twice as fast on every older phone we tried");
    expect(title).toBe("The new home screen is in the beta in light and dark and opens about twice as…");
    expect(titleOf("x".repeat(500)).length).toBeLessThanOrEqual(81);
  });

  test("has no address in it, which would become a second link", () => {
    expect(titleOf("Merged https://github.com/example/shop/pull/212 just now")).toBe("Merged Pull request 212 just now");
    expect(titleOf("https://example.com/how-to-fold-a-map")).toBe("How to fold a map");
    expect(titleOf("See post:post_other for the plan")).toBe("See Board post for the plan");
    expect(titleOf("![shot](x)")).toBe("Post from shop-lead");
  });
});

/** A phone with one feed, whose taps go to a real board. */
async function phone() {
  const running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  cleanups.push(running.stop);
  const base = `http://127.0.0.1:${running.server.port}`;
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) =>
    real(new URL(url, base), { ...init, headers: { ...(init?.headers as Record<string, string>), origin: base } })) as typeof fetch;
  cleanups.push(() => void (globalThis.fetch = real));

  const acting = new Map<string, { at: number; answer: Outgoing }>();
  /** What can still be taken back, as before its moment is over or while there is no connection. */
  const held = new Set<string>();
  const taps: Answer[] = [];
  const send = (answer: Answer) => {
    taps.push(answer);
    const { id, text, about, to, key = newSendKey() } = answer;
    if (!answer.atOnce) held.add(id);
    acting.set(id, { at: Date.now(), answer: { key, id, text, about, to, at: Date.now() } });
  };
  const takeBack = (id: string) => held.delete(id) && acting.delete(id);
  const state = async (): Promise<BoardState> => (await real(`${base}/api/state`)).json();
  let board = await state();
  const list = () => taskList(board, acting);
  return {
    ...running, base, real, taps, held, list, state,
    saved: (post: Post) => savedAs(list().open).get(post.id),
    tap: (post: Post) => toggleSaved(post, savedAs(list().open).get(post.id), board.todos, { acting, send, takeBack }),
    /** All of it arrives, and the page hears of it. */
    arrive: async () => {
      for (const { answer } of [...acting.values()]) await sendAnswer(answer.to as AnswerTarget, answer.text, answer.key);
      held.clear();
      acting.clear();
      board = await state();
    },
    says: () => allNotices().findLast((n) => n.kind === "said")?.text,
  };
}

const update = { agent: "shop-lead", host: "studio", repo: "shop", state: "done", message: "Saved cards are live. You can pay in one tap." } as const;

describe("saving a post", () => {
  test("puts it on your list with a link to it, at once and also after Board has it", async () => {
    const b = await phone();
    const post = b.hub.createPost(update);
    expect(b.saved(post)).toBeUndefined();
    b.tap(post);
    expect(b.says()).toBe("Saved to Tasks");
    for (const when of ["at once", "later"]) {
      if (when === "later") await b.arrive();
      expect(b.list().open).toHaveLength(1);
      expect(b.saved(post)).toMatchObject({
        agent: "you",
        message: "Saved cards are live",
        links: [{ url: `post:${post.id}`, name: null, title: "Saved cards are live. You can pay in one tap." }],
      });
    }
  });

  test("a second tap takes it off, and a third before that is sent keeps the task as it was", async () => {
    const b = await phone();
    const post = b.hub.createPost(update);
    b.tap(post);
    await b.arrive();
    const task = b.saved(post)!;
    b.hub.editTask(task.id, { instructions: "Show it to Sam" }, newSendKey());
    await b.arrive();

    b.tap(post);
    expect(b.saved(post)).toBeUndefined();
    b.tap(post);
    await b.arrive();
    expect(b.list().open).toMatchObject([{ id: task.id, details: "Show it to Sam" }]);

    b.tap(post);
    expect(b.taps.at(-1)).toMatchObject({ id: checkId(task.id), label: "Taken off Tasks" });
    expect(b.taps.at(-1)!.atOnce).toBeUndefined();
    await b.arrive();
    expect(b.list().open).toEqual([]);
    expect(b.db.getPost(task.id)).toBeNull();
    // Only the task, never the post
    expect(b.db.getPost(post.id)).not.toBeNull();
  });

  test("a tap back while there is no connection sends nothing at all", async () => {
    const b = await phone();
    const post = b.hub.createPost(update);
    b.tap(post);
    b.held.add(b.taps[0]!.id);
    b.tap(post);
    expect(b.saved(post)).toBeUndefined();
    expect(b.says()).toBe("Taken off Tasks");
    expect(b.taps).toHaveLength(1);
  });

  test("one you checked off can be saved again, and then comes on top", async () => {
    const b = await phone();
    const post = b.hub.createPost(update);
    b.tap(post);
    await b.arrive();
    const first = b.saved(post)!;
    b.hub.createReply({ postId: first.id, message: DONE, author: "you", source: "human", resolve: true }, true);
    await b.arrive();
    expect(b.saved(post)).toBeUndefined();
    b.tap(post);
    await b.arrive();
    expect(b.saved(post)!.id).not.toBe(first.id);
    expect(b.list().done.map((p) => p.id)).toEqual([first.id]);
  });

  test("a task from an agent that links to it is not yours", async () => {
    const b = await phone();
    const post = b.hub.createPost(update);
    b.hub.createPost({ agent: "shop-lead", state: "todo", message: "Read this", links: [{ url: `post:${post.id}`, name: null }] });
    await b.arrive();
    expect(b.list().open).toHaveLength(1);
    expect(b.saved(post)).toBeUndefined();
  });

  test("no agent sees it or is woken by it", async () => {
    const b = await phone();
    const heard: unknown[] = [];
    b.hub.runT3Action = async (req) => (heard.push(req), { ok: true });
    const post = b.hub.createPost(update);
    const before = b.db.getPost(post.id);
    b.tap(post);
    await b.arrive();
    const task = b.saved(post)!;
    const agent = await b.real(`${b.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_read", arguments: { for: "shop-lead", repo: "shop" } } }),
    });
    const read = await agent.text();
    expect(read).toContain(post.id);
    expect(read).not.toContain(task.id);
    const tasks = await (await b.real(`${b.base}/api/tasks?agent=shop-lead`)).text();
    expect(tasks).not.toContain(task.id);
    expect(b.db.getPost(post.id)).toEqual(before);
    expect(heard).toEqual([]);
  });

  test("a check that repeats itself doesn't take away the one you saved", async () => {
    const b = await phone();
    const check = { ...update, state: "note", replaceKey: "prod" } as const;
    const first = b.hub.createPost({ ...check, message: "Check 1 found something odd" });
    b.tap(first);
    await b.arrive();
    const second = b.hub.createPost({ ...check, message: "Check 2 is fine" });
    b.hub.createPost({ ...check, message: "Check 3 is fine" });
    expect(b.db.getPost(first.id)).not.toBeNull();
    expect(b.db.getPost(second.id)).toBeNull();
  });
});
