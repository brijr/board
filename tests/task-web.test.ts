import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { startBoardServer, type RunningBoardServer } from "../src/server";
import { linkedPost, linkedThread, typedLink } from "../src/shared/links";
import { postTarget, type AnswerTarget } from "../src/shared/answer";
import { newSendKey, replyToPost, sendAnswer } from "../src/web/api";
import { createOutbox, type Outgoing } from "../src/web/drafts";
import { startOf } from "../src/web/feed";
import { useUndoableActions } from "../src/web/hooks";
import { allNotices, dropNotice } from "../src/web/notices";
import { createAnswerQueue, type Outcome } from "../src/web/queue";
import { trimStateForCache } from "../src/web/stateCache";
import { addId, checkId, checkTarget, editId, isTaskAction, lastFromAgents, newTasks, taskList } from "../src/web/taskList";
import { DONE, NOT_DONE, YOU_DO_IT } from "../src/shared/tasks";
import { STREAM_LIMIT, type BoardState, type Post, type Reply } from "../src/shared/types";

const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
const task = (id: string, more: Partial<Post> = {}): Post => ({
  id, createdAt: at(1), agent: "shop-lead", source: "mcp", host: "studio", repo: "shop", branch: null, topic: null, to: null,
  state: "todo", message: `Task ${id}`, details: null, threadId: null, choices: [], multiSelect: false, recommended: null,
  resolvedAt: null, pickup: null, nudgedAt: null, images: [], actionUrl: null, links: [], touches: [], expiresAt: null,
  resolvedBy: null, handoff: null, replies: [], ...more,
});
const done = (id: string, minute: number, more: Partial<Post> = {}) => task(id, { resolvedAt: at(minute), resolvedBy: "you", ...more });

/** What you just did, before Board has word of it. */
const did = (id: string, to: AnswerTarget, text = "Done", key = newSendKey(), when = Date.parse(at(30))) =>
  [id, { at: when, answer: { key, id, text, about: "", to, at: when } satisfies Outgoing }] as const;
const check = (id: string) => did(checkId(id), postTarget(task(id), true));
const ids = ({ open, done }: ReturnType<typeof taskList>) => [open.map((p) => p.id), done.map((p) => p.id)];

describe("the list", () => {
  test("has the newest first, and everything done apart from it by when it was done", () => {
    const state = {
      todos: [task("a", { createdAt: at(1) }), task("b", { createdAt: at(3) }), task("c", { createdAt: at(2) })],
      doneTasks: [done("d", 5), done("e", 9)],
    };
    expect(ids(taskList(state, new Map()))).toEqual([["b", "c", "a"], ["e", "d"]]);
    // A board from before tasks says nothing about them
    expect(ids(taskList({} as BoardState, new Map()))).toEqual([[], []]);
  });

  test("leaves out questions, with answers to pick or saved for later", () => {
    const state = { todos: [task("a"), task("b", { deferred: true })] };
    expect(ids(taskList(state, new Map()))).toEqual([["a"], []]);
  });

  test("shows several you checked off at once, and one you took back again", () => {
    const state = { todos: [task("a"), task("b"), task("c")], doneTasks: [done("d", 5)] };
    const acting = new Map([check("a"), check("c"), did(checkId("d"), { kind: "task", change: "reopen", postId: "d" }, "Not done")]);
    const list = taskList(state, acting);
    expect(list.open.map((p) => p.id).sort()).toEqual(["b", "d"]);
    expect(list.open.find((p) => p.id === "d")).toMatchObject({ resolvedAt: null, resolvedBy: null });
    expect(list.done.map((p) => p.id).sort()).toEqual(["a", "c"]);
  });

  test("shows what you added, changed and deleted before Board has it, and each only once after", () => {
    const own = task("own", { agent: "you", source: "human", details: "Old", actionUrl: "https://old.example/", links: [] });
    const [first, second] = [newSendKey(), newSendKey()];
    const add = (key: string, text: string, minute: number) =>
      did(addId(key), { kind: "task", change: "add" }, text, key, Date.parse(at(minute)));
    const acting = new Map([
      add(first, "Buy milk", 40),
      add(second, "https://maps.example/how-to-fold-a-map", 41),
      did(editId("own"), { kind: "task", change: "edit", postId: "own", instructions: "", links: [{ url: "https://new.example/", name: "New" }] }, "Better words"),
      did(checkId("gone"), { kind: "task", change: "delete", postId: "gone" }, "Deleted"),
    ]);
    const state = { todos: [own, task("gone", { agent: "you" })] };
    const { open } = taskList(state, acting);
    expect(open.map((p) => p.message)).toEqual(["How to fold a map", "Buy milk", "Better words"]);
    expect(open[0]!.links).toEqual([{ url: "https://maps.example/how-to-fold-a-map", name: null }]);
    expect(open[2]).toMatchObject({ details: null, actionUrl: null, links: [{ url: "https://new.example/", name: "New" }] });
    // Board has it by now, and the word of that is still on its way here
    const arrived = { todos: [...state.todos, task(`post_${first}`, { agent: "you", message: "Buy milk", createdAt: at(40) })] };
    expect(taskList(arrived, acting).open.filter((p) => p.message === "Buy milk")).toHaveLength(1);
  });

  test("puts one you add on top, also on a phone whose clock is behind", () => {
    const key = newSendKey();
    const late = did(addId(key), { kind: "task", change: "add" }, "Mine", key, Date.parse(at(0)));
    expect(taskList({ todos: [task("a", { createdAt: at(20) })] }, new Map([late])).open[0]!.message).toBe("Mine");
  });

  test("takes in what a search found, but not what its agent took back, and believes Board's own copy", () => {
    const found = [task("a", { message: "Old words" }), done("x", 2), done("y", 3, { resolvedBy: "shop-lead" })];
    const list = taskList({ todos: [task("a", { message: "New words" })] }, new Map(), found);
    expect(ids(list)).toEqual([["a"], ["x"]]);
    expect(list.open[0]!.message).toBe("New words");
    // Its agent saw that it was done
    const saw: Reply = { id: "r", postId: "z", createdAt: at(2), author: "shop-lead", source: "mcp", message: "Done" } as Reply;
    expect(ids(taskList({ todos: [] }, new Map(), [done("z", 3, { resolvedBy: "shop-lead", replies: [saw] })]))).toEqual([[], ["z"]]);
  });

  test("only counts what agents added since you looked", () => {
    const open = [task("a", { createdAt: at(1) }), task("b", { createdAt: at(4) }), task("c", { createdAt: at(9), agent: "you" })];
    expect(lastFromAgents(open)).toBe(at(4));
    expect(newTasks(open, "")).toBe(2);
    expect(newTasks(open, at(1))).toBe(1);
    expect(newTasks(open, at(4))).toBe(0);
    expect(lastFromAgents([])).toBe("");
    expect([checkId("a"), editId("a"), addId("a"), "post:a"].map(isTaskAction)).toEqual([true, true, true, false]);
  });
});

test("a phone without a connection has what a task says to do, and what was done", () => {
  const state = {
    generatedAt: "now", boardUrl: "", mcpUrl: "", hubHost: "studio", needsYou: [], undelivered: [], nodes: [], stream: [],
    now: { t3Threads: [], agents: [] },
    todos: [task("a", { details: "1. Sign in" }), task("b", { details: "Long", deferred: true })],
    doneTasks: [done("c", 2, { details: "How it went" })],
  } as unknown as BoardState;
  const kept = trimStateForCache(state);
  expect(kept.todos.map((p) => p.details)).toEqual(["1. Sign in", null]);
  expect(kept.doneTasks!.map((p) => p.details)).toEqual(["How it went"]);
  expect("doneTasks" in trimStateForCache({ ...state, doneTasks: undefined })).toBe(false);
});

test("a search goes through everything, since the board leaves out tasks done a while ago", () => {
  const stream = [task("a", { createdAt: at(1) })];
  expect(startOf(stream, [])).toBeNull();
  expect(startOf(stream, ["milk"])! > `${at(59)},~`).toBe(true);
  const full = Array.from({ length: STREAM_LIMIT }, () => stream[0]!);
  expect(startOf(full, [])).toBe(`${at(1)},~`);
});

test("an address you type in a task's links can leave out https, and only goes where the board goes", () => {
  expect(typedLink("shop.example/orders?id=2")).toBe("https://shop.example/orders?id=2");
  expect(typedLink(" https://shop.example ")).toBe("https://shop.example/");
  expect(linkedPost(typedLink("post_abc123")!)).toBe("post_abc123");
  expect(linkedThread(typedLink("t3code://threads/env-1/build-1")!)).toBe("build-1");
  for (const no of ["", "milk", "two words.example", "javascript:alert(1)", "data:text/html,hi", "file:///etc/hosts", "ftp://shop.example", `https://shop.example/${"a".repeat(2000)}`]) {
    expect([no, typedLink(no)]).toEqual([no, null]);
  }
});

describe("without a connection", () => {
  let running: RunningBoardServer;
  let spies: Array<{ mockRestore: () => void }>;
  let online: boolean;
  /** Everything gets to Board, and its word back is lost. */
  let deaf: boolean;

  beforeEach(() => {
    running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
    [online, deaf] = [true, false];
    const [real, soon] = [globalThis.fetch, globalThis.setTimeout];
    const base = `http://127.0.0.1:${running.server.port}`;
    // The pauses between tries, which these tests have no use for
    const pauses = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
      soon(run, ms === 1000 || ms === 3000 ? 0 : ms)) as typeof setTimeout);
    const fetching = spyOn(globalThis, "fetch").mockImplementation((async (path: string, init: RequestInit = {}) => {
      if (!online) throw new TypeError("Load failed");
      const res = await real(`${base}${path}`, {
        method: init.method, body: init.body, headers: { ...(init.headers as Record<string, string>), origin: base },
      });
      if (deaf) throw new TypeError("Load failed");
      return res;
    }) as unknown as typeof fetch);
    spies = [pauses, fetching];
  });
  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    running.stop();
  });

  function phone() {
    const kept = new Map<string, string>();
    const outbox = createOutbox({ getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) });
    const outcomes: Array<[string, Outcome]> = [];
    const queue = createAnswerQueue({
      outbox,
      onChange: () => {},
      onOutcome: (answer, outcome) => outcomes.push([answer.label ?? answer.text, outcome]),
      onSent: () => {},
    });
    let clock = Date.now();
    const act = (id: string, to: AnswerTarget, text: string, key = newSendKey()) => {
      const answer: Outgoing = { key, id, text, about: "", to, at: clock++ };
      outbox.add(answer);
      return queue.deliver(answer);
    };
    return {
      queue, outbox, outcomes, act,
      add: (text: string) => {
        const key = newSendKey();
        return { id: `post_${key}`, sent: act(addId(key), { kind: "task", change: "add" }, text, key) };
      },
      check: (postId: string) => act(checkId(postId), postTarget(task(postId), true), "Done"),
    };
  }
  const board = () => {
    const { todos, doneTasks } = running.hub.getState();
    return { open: todos.map((p) => p.message).sort(), done: (doneTasks ?? []).map((p) => p.message).sort() };
  };

  test("what you add, change and check off waits, and arrives once and in order", async () => {
    const { queue, outbox, add, check, act, outcomes } = phone();
    online = false;
    const added = ["One", "Two", "Three"].map(add);
    expect(await Promise.all(added.map((a) => a.sent))).toEqual(["waiting", "waiting", "waiting"]);
    // Neither can go before the task is there
    expect(await act(editId(added[1]!.id), { kind: "task", change: "edit", postId: added[1]!.id, instructions: "Soon", links: [] }, "Two, better")).toBe("waiting");
    expect(await check(added[0]!.id)).toBe("waiting");
    expect(board()).toEqual({ open: [], done: [] });

    online = true;
    await Promise.all([queue.flush(), queue.flush()]);
    expect(board()).toEqual({ open: ["Three", "Two, better"], done: ["One"] });
    expect(outbox.all()).toEqual([]);
    expect(outcomes.map(([, outcome]) => outcome)).toEqual(["sent", "sent", "sent", "sent", "sent"]);
  });

  test("one that arrived without word of it is not on the list twice", async () => {
    const { queue, add } = phone();
    deaf = true;
    expect(await add("Buy milk").sent).toBe("waiting");
    expect(board().open).toEqual(["Buy milk"]);
    deaf = false;
    await queue.flush();
    await queue.flush();
    expect(board().open).toEqual(["Buy milk"]);
  });

  test("checking off one that is still on its way waits for it, and then goes by itself", async () => {
    const { queue, outbox, add, check } = phone();
    const { id, sent } = add("Quick one");
    expect(await check(id)).toBe("waiting");
    expect(await sent).toBe("sent");
    await queue.flush();
    expect(outbox.all()).toEqual([]);
    expect(board()).toEqual({ open: [], done: ["Quick one"] });
  });

  test("the last of several changes counts", async () => {
    const { queue, add, act } = phone();
    const { id, sent } = add("Words");
    await sent;
    online = false;
    const edit = (text: string) => {
      queue.replace(editId(id), true);
      return act(editId(id), { kind: "task", change: "edit", postId: id, instructions: "", links: [] }, text);
    };
    await edit("Better words");
    await edit("Best words");
    online = true;
    await queue.flush();
    expect(board().open).toEqual(["Best words"]);
  });
});

describe("one tap soon after another on the same task", () => {
  const UNDO_MS = 40;
  let running: RunningBoardServer;
  let spies: Array<{ mockRestore: () => void }>;
  let page: ReturnType<typeof useUndoableActions>;
  /** What reached Board, in order. */
  let asked: string[];
  /** Whether a request gets there. */
  let connected: (path: string) => boolean;
  /** How many requests are on their way. */
  let underWay = 0;

  beforeEach(() => {
    running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
    [asked, connected] = [[], () => true];
    const [real, soon] = [globalThis.fetch, globalThis.setTimeout];
    const base = `http://127.0.0.1:${running.server.port}`;
    spies = [
      // The moment to undo is short, and the pauses between tries are none
      spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
        soon(run, ms === 6000 ? UNDO_MS : ms === 1000 || ms === 3000 ? 0 : ms)) as typeof setTimeout),
      spyOn(globalThis, "fetch").mockImplementation((async (path: string, init: RequestInit = {}) => {
        if (!connected(path)) throw new TypeError("Load failed");
        const { message } = init.body ? JSON.parse(String(init.body)) : {};
        asked.push(message ?? path.split("/").at(-1));
        underWay++;
        return real(`${base}${path}`, { method: init.method, body: init.body, headers: { ...(init.headers as Record<string, string>), origin: base } })
          .finally(() => underWay--);
      }) as unknown as typeof fetch),
    ];
    renderToString(createElement(() => ((page = useUndoableActions(() => {})), null)));
  });
  afterEach(async () => {
    for (const { id } of allNotices()) dropNotice(id);
    spies.forEach((s) => s.mockRestore());
    await running.stop();
  });

  const add = (agent: string) =>
    running.hub.createPost({ agent, host: "studio", state: "todo", message: "Sign the lease", source: agent === "you" ? "human" : "mcp" }).id;
  /** One that you did a while ago. */
  const finished = (agent: string) => {
    const id = add(agent);
    running.hub.createReply({ postId: id, message: DONE, author: "you", source: "human", resolve: true });
    return id;
  };
  /** What was tapped last on each. The page would know, but it isn't drawn here. */
  const acting = new Map<string, { at: number; answer: Outgoing }>();
  const shown = (id: string) => {
    const { todos, doneTasks } = running.hub.getState();
    const { open, done } = taskList({ todos, doneTasks }, acting);
    return [...open, ...done].find((p) => p.id === id)!;
  };
  const send = (id: string, to: AnswerTarget, text = "") => {
    const key = newSendKey();
    page.send({ id: checkId(id), key, to, text, label: text || "Changed", about: "" });
    acting.set(checkId(id), { at: Date.now(), answer: { key, id: checkId(id), to, text, about: "", at: Date.now() } });
  };
  const tap = {
    done: (id: string) => send(id, checkTarget(shown(id), acting, []), DONE),
    youDoIt: (id: string) => send(id, checkTarget(shown(id), acting, []), YOU_DO_IT),
    putBack: (id: string) => send(id, { kind: "task", change: "reopen", postId: id }),
    delete: (id: string) => send(id, { kind: "task", change: "delete", postId: id }),
  };
  beforeEach(() => acting.clear());
  /** Once the moment to undo is over, and all that went out then has been answered. */
  const later = async () => {
    await Bun.sleep(UNDO_MS * 5);
    for (let quiet = 0; quiet < 10; await Bun.sleep(2)) quiet = underWay ? 0 : quiet + 1;
  };
  const post = (id: string) => running.db.getPost(id);
  const said = (id: string) => post(id)!.replies.map((r) => r.message);

  test("the last one is what happens, and the only one Board hears of", async () => {
    const own = add("you");
    tap.done(own);
    tap.delete(own);
    await later();
    expect([post(own), asked]).toEqual([null, [own]]);

    asked = [];
    const agents = finished("shop-lead");
    tap.putBack(agents);
    tap.youDoIt(agents);
    await later();
    expect([said(agents), asked]).toEqual([[DONE, YOU_DO_IT], [YOU_DO_IT]]);
    expect(post(agents)!.resolvedAt).not.toBeNull();
  });

  test("Undo takes back only the last one, and can be tapped again for the one before", async () => {
    const id = finished("shop-lead");
    tap.putBack(id);
    tap.youDoIt(id);
    page.undo();
    await later();
    expect(said(id)).toEqual([DONE, NOT_DONE]);

    const own = add("you");
    tap.done(own);
    tap.delete(own);
    page.undo();
    page.undo();
    await later();
    expect(post(own)).toMatchObject({ resolvedAt: null, replies: [] });
  });

  test("also while the first one waits for a connection", async () => {
    const [id, other] = [finished("shop-lead"), finished("shop-lead")];
    connected = () => false;
    tap.putBack(id);
    tap.putBack(other);
    await later();
    tap.youDoIt(id);
    tap.youDoIt(other);
    await later();
    connected = () => true;
    // Whatever else waits goes out along with this
    expect(page.takeBack(checkId(other))).toBe(true);
    await later();
    expect([said(id), said(other)]).toEqual([[DONE, YOU_DO_IT], [DONE, NOT_DONE]]);
  });

  test("one that got stuck on its way doesn't come after it", async () => {
    const id = finished("shop-lead");
    // Nothing about it gets there, so it has given up by the time the next one goes
    connected = (path) => !path.endsWith("/reopen") && !path.startsWith("/api/sent/");
    tap.putBack(id);
    const going = page.sendNow(checkId(id));
    tap.youDoIt(id);
    await going;
    await later();
    connected = () => true;
    // The next thing that is sent takes along whatever waits
    page.send({ id: addId("x"), key: newSendKey(), to: { kind: "task", change: "add" }, text: "Buy milk", label: "Added", about: "", atOnce: true });
    await later();
    expect(said(id)).toEqual([DONE, YOU_DO_IT]);
  });

  test("words written on it take along what you did just before", async () => {
    const write = async (id: string, text: string) => {
      const p = shown(id);
      await page.sendNow(checkId(id));
      await replyToPost(p, text, false, newSendKey(), []);
    };
    const id = finished("shop-lead");
    tap.putBack(id);
    await write(id, "On Friday");
    expect(said(id)).toEqual([DONE, NOT_DONE, "On Friday"]);
    // The board on the page may be a moment behind all of that
    const other = add("shop-lead");
    tap.youDoIt(other);
    await write(other, "With the blue pen");
    expect(said(other)).toEqual([YOU_DO_IT, "With the blue pen"]);
  });

  test("a second one right after the first got there knows of it, before the page does", async () => {
    const id = finished("shop-lead");
    const before = shown(id);
    tap.putBack(id);
    await page.sendNow(checkId(id));
    const { open } = taskList({ todos: [], doneTasks: [before] }, acting);
    send(id, checkTarget(open[0]!, acting, []), DONE);
    await later();
    expect(said(id)).toEqual([DONE, NOT_DONE, DONE]);
  });
});
