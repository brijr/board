import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import "./loopback";
import { startBoardServer } from "../src/server";
import { linkKind, linkName, linkPlace, linksOf, linkTitle, readAddress, readTask, shortAddresses } from "../src/shared/links";
import type { BoardState, Post, T3Thread } from "../src/shared/types";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

const T3 = "https://t3.example.ts.net";
const PULL = "https://github.com/acme/shop/pull/12";
const THREAD = "t3-thread://v2/env-1/build-1";

let keys = 0;
const newKey = () => `l${String(++keys).padStart(20, "0")}`;

const thread = (id: string, title: string, host: string): T3Thread => ({
  id, host, t3Url: `${T3}/env-1/${id}`, projectId: "p", projectTitle: "shop", title, provider: "claude",
  branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "idle",
  latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [],
});

function start(extra: Partial<Parameters<typeof startBoardServer>[0]> = {}) {
  const running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio", deliveryGraceMs: 30, ...extra });
  cleanups.push(running.stop);
  const { hub } = running;
  const base = `http://127.0.0.1:${running.server.port}`;
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(url.startsWith("http") ? url : base + url, {
      method,
      headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, body: (text.startsWith("{") ? JSON.parse(text) : text) as any };
  };
  hub.runT3Action = async () => ({ ok: true });
  for (const [host, ...threads] of [["studio", thread("build-1", "Build the new checkout", "studio")], ["laptop", thread("secret-1", "Plan the surprise", "laptop")]] as const) {
    hub.syncT3Node({ host, t3Url: T3, relayUrl: null, projects: [], workflowQuestions: [], threads: [...threads] });
  }
  return {
    ...running, base, call,
    human: (method: string, url: string, body?: unknown) => call(method, url, body, { origin: base }),
    agentAdds: (links: unknown, more: Record<string, unknown> = {}) =>
      call("POST", "/api/tasks", { agent: "shop-lead", repo: "shop", host: "studio", title: `Sign ${++keys}`, links, ...more }),
    mcp: async (args: Record<string, unknown>, at = base) => {
      const res = await call("POST", `${at}/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_task", arguments: args } });
      return { text: res.body.result.content[0].text as string, isError: Boolean(res.body.result.isError) };
    },
    task: (id: string) => hub.getState().todos.find((p) => p.id === id) as Post,
  };
}

describe("addresses", () => {
  test("are kept one way, whichever way they were written", () => {
    expect(readAddress(" https://Example.com ")).toBe("https://example.com/");
    for (const post of ["post_abc123", "post:post_abc123", "[post:post_abc123]"]) expect(readAddress(post)).toBe("post:post_abc123");
    for (const t of [THREAD, `${THREAD}?message=3`, "t3code://threads/env-1/build-1", "https://app.t3.codes/threads/env-1/build-1/"]) expect(readAddress(t)).toBe(THREAD);
    for (const bad of [
      "javascript:alert(1)", " JavaScript:alert(1)", "java\nscript:alert(1)", "data:text/html,<b>x</b>", "file:///etc/passwd", "/Users/x", "example.com", "ftp://example.com", "blob:https://example.com/1", "t3code://settings", "t3-thread://x", "mailto:a@example.com", "post:", "",
    ]) {
      expect([bad, readAddress(bad)]).toEqual([bad, null]);
    }
  });

  test("have a name people can read, and say where they lead", () => {
    const named = (url: string, more = {}) => {
      const link = { url, name: null, ...more };
      return [linkKind(url), linkName(link), linkPlace(link)];
    };
    expect(named(`https://www.example.com/a/${"very-long-".repeat(30)}?token=x`)).toEqual(["web", "example.com", null]);
    expect(named("https://example.com/lease", { name: "The lease" })).toEqual(["web", "The lease", "example.com"]);
    expect(named(PULL)).toEqual(["pull", "Pull request 12", "shop"]);
    expect(named(`${PULL}/files#diff-1`)).toEqual(["pull", "Pull request 12", "shop"]);
    expect(named("https://github.com/acme/shop/issues/12")).toEqual(["web", "github.com", null]);
    expect(named("post:post_1")).toEqual(["post", "Board post", null]);
    expect(named("post:post_1", { title: "New header is live" })).toEqual(["post", "New header is live", "Board"]);
    expect(named(THREAD, { title: "Build it" })).toEqual(["thread", "Build it", "T3"]);
    expect(named(THREAD, { title: "Build it", name: "The work" })).toEqual(["thread", "The work", "T3"]);
  });

  test("an older post's button is its first link", () => {
    const link = { url: "https://example.com/a", name: null };
    expect(linksOf({ actionUrl: "https://example.com/a" })).toEqual([link]);
    expect(linksOf({ actionUrl: "https://example.com/a", links: [{ ...link, name: "A" }] })).toEqual([{ ...link, name: "A" }]);
    expect(linksOf({ actionUrl: null })).toEqual([]);
  });
});

describe("what the human types or pastes", () => {
  const read = (text: string) => {
    const { title, links } = readTask(text);
    return [title, ...links.map((l) => l.name ?? l.url)];
  };
  test("only an address is a link and no title", () => {
    expect(read("https://example.com/lease")).toEqual([null, "https://example.com/lease"]);
    expect(read(` ${PULL}\n`)).toEqual([null, PULL]);
    expect(read("https://a.example/ https://b.example/")).toEqual([null, "https://a.example/", "https://b.example/"]);
    expect(read(THREAD)).toEqual([null, THREAD]);
  });
  test("words with an address keep the words, and still read well", () => {
    expect(read("Renew passport https://example.com/renew")).toEqual(["Renew passport", "https://example.com/renew"]);
    expect(read("Renew passport: https://example.com/renew.")).toEqual(["Renew passport", "https://example.com/renew"]);
    expect(read("Renew passport\nhttps://example.com/renew")).toEqual(["Renew passport", "https://example.com/renew"]);
    expect(read("https://example.com/form fill this in")).toEqual(["fill this in", "https://example.com/form"]);
    expect(read("Sign up at https://www.example.com/join")).toEqual(["Sign up at example.com", "https://www.example.com/join"]);
    expect(read("Read https://example.com/a and reply")).toEqual(["Read example.com and reply", "https://example.com/a"]);
    expect(read("Compare https://a.example/ and https://b.example/")).toEqual(["Compare a.example and b.example", "https://a.example/", "https://b.example/"]);
    expect(read("Sign [the lease](https://example.com/l) today")).toEqual(["Sign the lease today", "the lease"]);
    expect(read("🎂 https://example.com/cake")).toEqual(["🎂", "https://example.com/cake"]);
    expect(read("Buy milk (https://example.com/milk_(drink))")).toEqual(["Buy milk", "https://example.com/milk_(drink)"]);
  });
  test("words without one stay as they are", () => {
    for (const text of ["Buy the ring", "Pay $12.50 at 5:30", "Ask about a/b.test", "Look at javascript:alert(1)"]) expect(read(text)).toEqual([text]);
  });
  test("a page's address gives a title when there are words in it", () => {
    const title = (url: string) => linkTitle({ url, name: null });
    expect(title("https://example.com/blog/how-to-renew-a-passport")).toBe("How to renew a passport");
    expect(title("https://example.com/new_lease_2026.html")).toBe("New lease 2026");
    for (const plain of ["https://example.com/", "https://example.com/lease", "https://example.com/d/1a2b-3c4d-99ff", "https://example.com/%E2%9C%93-a"]) {
      expect(title(plain)).toBe("example.com");
    }
    expect(title(PULL)).toBe("Pull request 12");
  });
  test("a long address in a title is cut to its site", () => {
    expect(shortAddresses("See https://www.example.com/a/b?c=d, then go")).toBe("See example.com, then go");
  });
});

describe("an agent's links", () => {
  test("of every kind, with and without a name", async () => {
    const b = start();
    const post = b.hub.createPost({ agent: "web-lead", host: "studio", repo: "shop", state: "done", message: `**New header** is live. ${"More words. ".repeat(20)}` });
    const { status, body } = await b.agentAdds(
      [{ url: "https://example.com/lease", name: " The\n lease " }, PULL, `post:${post.id}`, "thread:build-1", { url: `${T3}/env-1/build-1?x=1` }, { url: `https://board.example/?item=post:${post.id}` }],
      { instructions: "1. Open it\n2. Sign" }
    );
    expect(status).toBe(201);
    const links = [
      { url: "https://example.com/lease", name: "The lease" },
      { url: PULL, name: null },
      { url: `post:${post.id}`, name: null },
      { url: THREAD, name: null },
    ];
    // The same one twice is there once
    expect(body).toMatchObject({ instructions: "1. Open it\n2. Sign", links });
    const task = b.task(body.id);
    expect(task.details).toBe("1. Open it\n2. Sign");
    expect(task.links!.map(linkName)).toEqual([
      "The lease", "Pull request 12", "New header is live. More words. More words. More words. More words. More words…", "Build the new checkout",
    ]);
    // A page saved before there were links still has its button
    expect(task.actionUrl).toBe("https://example.com/lease");
    // What they are called now is only added when somebody looks
    expect(JSON.stringify(b.db.getPost(body.id))).not.toContain("Build the new checkout");
    b.hub.syncT3Node({ host: "studio", t3Url: T3, relayUrl: null, projects: [], workflowQuestions: [], threads: [thread("build-1", "Checkout, done", "studio")] });
    expect(linkName(b.task(body.id).links![3]!)).toBe("Checkout, done");
    const found = (await b.human("GET", "/api/search?q=sign")).body.posts.find((p: Post) => p.id === body.id);
    expect(linkName(found.links[3])).toBe("Checkout, done");
  });

  test("the tool takes them the same way", async () => {
    const b = start();
    const added = await b.mcp({ agent: "shop-lead", title: "  Sign\nthe lease ", instructions: "Page 9", links: [{ url: "https://example.com/lease", name: "The lease" }, "thread:build-1"] });
    expect(added.isError).toBe(false);
    expect(b.hub.getState().todos).toMatchObject([
      { message: "Sign the lease", details: "Page 9", links: [{ name: "The lease" }, { url: THREAD, title: "Build the new checkout" }] },
    ]);
    const bad = await b.mcp({ agent: "shop-lead", title: "Pay", links: ["javascript:alert(1)"] });
    expect(bad).toMatchObject({ isError: true, text: expect.stringContaining("`links[0]`: `javascript:alert(1)` isn't a link the board can open") });
    expect(b.hub.getState().todos).toHaveLength(1);
  });

  test("that are no good are refused with the reason, and nothing is added", async () => {
    const b = start();
    const own = (await b.human("POST", "/api/tasks", { title: "Buy the ring", key: newKey() })).body.id;
    const web = (n: number) => Array.from({ length: n }, (_, i) => `https://example.com/${i}`);
    for (const [links, why] of [
      [["https://example.com", "javascript:alert(1)"], "`links[1]`: `javascript:alert(1)` isn't a link the board can open. Give an http(s) address, a post on this board (post:post_abc123) or a T3 thread (thread:ID)."],
      [["data:text/html,x"], "isn't a link the board can open"],
      [["file:///etc/hosts"], "isn't a link the board can open"],
      [["example.com"], "isn't a link the board can open"],
      [["post:post_nope"], "no post `post_nope` on this board"],
      // Nor does it say that this is there
      [[`post:${own}`], `no post \`${own}\` on this board`],
      [["thread:nope"], "no T3 thread `nope` on this board"],
      [[{ url: `https://example.com/${"x".repeat(2000)}` }], "2000 is the most"],
      [[{ url: "https://example.com", name: "x".repeat(101) }], "100 is the most"],
      [web(11), "10 at most"],
      [[{ name: "No address" }], 'must be an array of links, e.g. [{"url"'],
      [[{ url: "https://example.com", label: "x" }], "must be an array of links"],
      ["https://example.com", "must be an array of links"],
      [[{ url: 5 }], "`url` is required"],
    ] as const) {
      const { status, body } = await b.agentAdds(links);
      expect([links, status, body.error]).toEqual([links, 400, expect.stringContaining(why)]);
    }
    expect((await b.agentAdds([], { title: "x".repeat(201) })).body.error).toBe(
      "Body: `title` is 201 characters, and 200 is the most. Keep it to one short line and put the how-to in `instructions`."
    );
    expect((await b.agentAdds([], { instructions: "x".repeat(10_001) })).body.error).toContain("10000 is the most");
    expect(b.hub.getState().todos).toHaveLength(1);
    expect((await b.agentAdds(web(10))).status).toBe(201);
  });

  test("a scoped board doesn't say what a post or thread it can't see is called", async () => {
    const b = start({ scopedListeners: [{ name: "work", port: 0, hostname: "127.0.0.1", hosts: ["studio"], repos: ["shop"] }] });
    const work = `http://127.0.0.1:${b.scoped[0]!.server.port}`;
    const hidden = b.hub.createPost({ agent: "diary-lead", host: "studio", repo: "diary", state: "done", message: "Diary is written" });
    const visible = b.hub.createPost({ agent: "web-lead", host: "studio", repo: "shop", state: "done", message: "Header is live" });
    // Added on the main board, about something both can see
    const links = [`post:${hidden.id}`, "thread:secret-1", `post:${visible.id}`, "thread:build-1"];
    const { id } = (await b.agentAdds(links)).body;
    expect(b.task(id).links!.map(linkName)).toEqual(["Diary is written", "Plan the surprise", "Header is live", "Build the new checkout"]);
    const look = async () => {
      const state = (await b.call("GET", `${work}/api/state`)).body as BoardState;
      const shown = [...state.todos, ...state.doneTasks!].find((p) => p.id === id)!;
      expect(shown.links!.map(linkName)).toEqual(["Board post", "T3 thread", "Header is live", "Build the new checkout"]);
      for (const url of ["/api/state", "/api/search?q=sign", `/api/posts/${id}`, "/api/posts", "/api/tasks?agent=shop-lead", "/api/read?full=1"]) {
        expect((await b.call("GET", work + url)).text).not.toMatch(/Diary is written|Plan the surprise/);
      }
      expect((await b.mcp({ action: "list", agent: "shop-lead" }, work)).text).not.toMatch(/Diary is written|Plan the surprise/);
    };
    await look();
    await b.human("POST", `/api/posts/${id}/replies`, { message: "Done", author: "you", source: "human", resolve: true, key: newKey() });
    await look();
    expect((await b.call("GET", `${work}/api/posts/${hidden.id}`)).status).toBe(404);

    // And adding a link to one there is told the same as for one that doesn't exist
    const add = async (link: string) =>
      (await b.call("POST", `${work}/api/tasks`, { agent: "work-lead", host: "studio", repo: "shop", title: "x", links: [link] })).body.error;
    expect(await add(`post:${hidden.id}`)).toBe(`Body: \`links[0]\`: no post \`${hidden.id}\` on this board.`);
    expect((await add("thread:secret-1")).replace("secret-1", "nope")).toBe(await add("thread:nope"));
    expect(await b.mcp({ agent: "work-lead", title: "x", links: [`post:${hidden.id}`] }, work)).toMatchObject({ isError: true, text: expect.stringContaining("no post") });
    // The thread's own address says no more than what was sent
    expect((await b.call("POST", `${work}/api/tasks`, { agent: "work-lead", host: "studio", repo: "shop", title: "x", links: [`${T3}/env-1/secret-1`] })).body.links).toEqual([
      { url: `${T3}/env-1/secret-1`, name: null },
    ]);
  });
});

describe("the human's own", () => {
  test("a pasted address becomes a task with a title and a link", async () => {
    const b = start();
    const post = b.hub.createPost({ agent: "web-lead", host: "studio", repo: "shop", state: "done", message: "Header is live" });
    const add = async (title: string) => {
      const { status, body } = await b.human("POST", "/api/tasks", { title, key: newKey() });
      expect(status).toBe(201);
      return [body.title, body.links.map((l: { url: string }) => l.url)];
    };
    expect(await add("https://example.com/how-to-renew-a-passport?utm=1")).toEqual(["How to renew a passport", ["https://example.com/how-to-renew-a-passport?utm=1"]]);
    expect(await add(PULL)).toEqual(["Pull request 12", [PULL]]);
    expect(await add(`post:${post.id}`)).toEqual(["Header is live", [`post:${post.id}`]]);
    expect(await add(`${T3}/env-1/build-1`)).toEqual(["Build the new checkout", [THREAD]]);
    expect(await add("Renew passport https://example.com/renew")).toEqual(["Renew passport", ["https://example.com/renew"]]);
    expect(await add("Look at javascript:alert(1)")).toEqual(["Look at javascript:alert(1)", []]);
  });

  test("notes and links can be changed one at a time, and emptied", async () => {
    const b = start();
    const { id } = (await b.human("POST", "/api/tasks", { title: "Renew passport https://example.com/renew", key: newKey() })).body;
    const edit = async (change: Record<string, unknown>) => {
      const res = await b.human("PATCH", `/api/tasks/${id}`, { ...change, key: newKey() });
      const { message, details, links = [], actionUrl } = b.db.getPost(id)!;
      return [res.status, message, details, links.map((l) => l.url), actionUrl];
    };
    const first = "https://example.com/renew";
    const second = "https://example.com/photo";
    expect(await edit({ instructions: "- Photo\n- Old passport" })).toEqual([200, "Renew passport", "- Photo\n- Old passport", [first], first]);
    expect(await edit({ links: [{ url: second, name: "Photo" }, { url: first }] })).toEqual([200, "Renew passport", "- Photo\n- Old passport", [second, first], second]);
    expect(await edit({ title: "Renew both" })).toEqual([200, "Renew both", "- Photo\n- Old passport", [second, first], second]);
    expect(await edit({ title: "  ", instructions: "" })).toEqual([200, "Renew both", null, [second, first], second]);
    expect(await edit({ links: [] })).toEqual([200, "Renew both", null, [], null]);
    expect(await edit({ links: ["javascript:alert(1)"] })).toEqual([400, "Renew both", null, [], null]);
  });
});

test("a search finds a task by where its links lead and what they are called", async () => {
  const { agentAdds, call } = start();
  const { body } = await agentAdds([{ url: "https://forms.example/lease", name: "Rental agreement" }, { url: PULL }]);
  await agentAdds([]);
  const id = body.id ?? body.task?.id;
  for (const words of ["rental", "forms.example", "pull/12", "agreement lease"]) {
    const found = await call("GET", `/api/search?q=${encodeURIComponent(words)}`);
    expect([words, found.body.posts.map((p: Post) => p.id)]).toEqual([words, [id]]);
  }
  expect((await call("GET", "/api/search?q=url")).body.posts).toEqual([]);
});

test("a board from before links opens, and an older version can still write to it", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "board-links-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "board.sqlite");
  const first = start({ dbPath, maintenance: false });
  const old = first.hub.createPost({ agent: "shop-lead", host: "studio", repo: "shop", state: "todo", message: "Sign the form", details: "Page 2", actionUrl: "https://example.com/form" });
  await first.stop();
  const db = new Database(dbPath);
  db.exec(`ALTER TABLE posts DROP COLUMN links_json`);
  db.close();

  const again = start({ dbPath, maintenance: false });
  expect(linksOf(again.task(old.id))).toEqual([{ url: "https://example.com/form", name: null }]);
  const { id } = (await again.agentAdds([{ url: "https://example.com/new", name: "New" }])).body;
  await again.stop();

  // As that version writes one, which knows nothing of the column
  const back = new Database(dbPath);
  back.exec(`INSERT INTO posts (id, created_at, agent, source, host, state, message) VALUES ('post_old', '2026-12-01T00:00:00.000Z', 'x', 'http', 'studio', 'todo', 'From before')`);
  expect(back.query(`SELECT action_url FROM posts WHERE id = ?`).get(id)).toEqual({ action_url: "https://example.com/new" });
  back.close();
  expect(start({ dbPath, maintenance: false }).task("post_old")).toMatchObject({ message: "From before", actionUrl: null });
});
