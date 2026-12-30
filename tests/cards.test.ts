import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { startBoardServer } from "../src/server";
import type { NeedsYouItem, Post } from "../src/shared/types";
import { asShown, type Card, laterFrom } from "../src/web/cards";
import { AnswerBox, tick } from "../src/web/components/AnswerBox";

test("the questions that can wait are one list, the oldest first, with one put off a moment ago and no tasks", () => {
  const { hub, stop } = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  try {
    const make = (minutes: number, extra: Partial<Post>) => {
      const { id } = hub.createPost({ agent: "shop-lead", host: "studio", repo: "shop", ...extra } as never);
      hub.db.db.query("UPDATE posts SET created_at = ? WHERE id = ?").run(new Date(Date.now() - minutes * 60_000).toISOString(), id);
      return id;
    };
    const ask = { state: "needs-you" as const, choices: ["Small", "Large"], recommended: "Large" };
    const calm = make(5, { ...ask, state: "todo", message: "Which color?" });
    make(15, { state: "todo", message: "Sign the form", details: "Page two" });
    const saved = make(20, { ...ask, message: "Which plan?" });
    const question = make(10, { ...ask, message: "Which size?" });
    hub.deferToTodo(saved);

    const read = () => hub.getState();
    const cards = laterFrom(read().todos, []);
    expect(cards.map((c) => c.postId)).toEqual([saved, calm]);
    expect(cards[0]).toMatchObject({ state: "todo", kind: "post", actor: "shop-lead", title: "shop", choices: ["Small", "Large"], recommended: "Large" });
    expect(cards[1]).toMatchObject({ message: "Which color?", choices: ["Small", "Large"] });

    // It keeps its id and its place from the tap until the board has moved it, so its card moves and nothing else
    const putOff = read().needsYou.filter((i): i is Extract<NeedsYouItem, { kind: "post" }> => i.kind === "post");
    const atOnce = laterFrom(read().todos, putOff);
    expect(atOnce.map((c) => c.postId)).toEqual([saved, question, calm]);
    hub.deferToTodo(question);
    expect(laterFrom(read().todos, []).map((c) => c.id)).toEqual(atOnce.map((c) => c.id));
    expect(laterFrom(read().todos, putOff).map((c) => c.id)).toEqual(atOnce.map((c) => c.id));
    expect(putOff[0]!.id).toBe(atOnce[1]!.id);
  } finally {
    stop();
  }
});

test("a question that takes several can be answered with all of them in one tap, and that tap taken back", () => {
  const choices = ["Fix the typo", "Sort the list", "Update the guide"];
  expect(tick([], ["Sort the list"])).toEqual(["Sort the list"]);
  expect(tick(["Sort the list"], ["Sort the list"])).toEqual([]);
  expect(tick([], choices)).toEqual(choices);
  expect(tick(["Sort the list"], choices).sort()).toEqual(choices);
  expect(tick([...choices].reverse(), choices)).toEqual([]);

  const nothing = () => {};
  const look = (chosen: string[], multi = true) => renderToString(createElement(AnswerBox, { choices, multi, chosen, onToggle: nothing, onAnswer: nothing }));
  expect(look([])).toContain("Pick all");
  expect(look(["Sort the list"])).toContain("Pick all");
  expect(look(choices)).toContain("Pick none");
  expect(look([], false)).not.toContain("Pick");
});

test("an agent is told which choices its card had no room for", async () => {
  const { server, db, stop } = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  const base = `http://127.0.0.1:${server.port}`;
  const home = mkdtempSync(path.join(os.tmpdir(), "board-choices-"));
  try {
    const ten = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", " Ten "];
    const post = { agent: "shop-lead", repo: "shop", state: "needs-you", message: "Which may go ahead?" };
    const send = async (to: string, body: object) =>
      (await (await fetch(base + to, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
    const tool = async (name: string, args: object) =>
      (await send("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result.content[0].text as string;
    const ways: Array<(choices: string[]) => Promise<string>> = [
      (choices) => tool("board_ask", { agent: "shop-lead", repo: "shop", question: post.message, choices, multi_select: true }),
      (choices) => tool("board_post", { ...post, choices, multi_select: true }),
      async (choices) => (await send("/api/posts", { ...post, choices, multiSelect: true })).hints.join("\n"),
      (choices) => {
        const line = ["post", post.message, "--state", "needs-you", "--choices", choices.join(",")];
        const env = { HOME: home, PATH: "/usr/bin:/bin", USER: "tester", BOARD_URL: base };
        return new Response(Bun.spawn([process.execPath, path.join(import.meta.dir, "../bin/board.ts"), ...line], { env, cwd: home, stdin: "ignore" }).stdout).text();
      },
    ];
    for (const way of ways) {
      expect(await way(ten)).toContain(`A card holds 8 choices, so the human can't see "Nine", "Ten". Ask about the rest on a second card.`);
      expect(db.listPosts({ limit: 1 })[0]!.choices).toEqual(ten.slice(0, 8));
      // An empty one doesn't take a place
      const fits = await way(["", ...ten.slice(0, 8)]);
      expect(fits).not.toBe("");
      expect(fits).not.toContain("A card holds");
    }
  } finally {
    stop();
    rmSync(home, { recursive: true, force: true });
  }
});

const card = {
  id: "post:p1", kind: "post", postId: "p1", state: "needs-you", actor: "release", repo: "shop", host: "studio", title: "shop", message: "Run the cleanup?", details: null, createdAt: "2026-06-01T12:00:00.000Z",
  choices: ["Yes", "No"], multiSelect: false, recommended: "No", images: [{ id: "img_1", width: 400, height: 120 }], actionUrl: "https://example.com/preview", replies: [], threadId: null, t3Url: null, branch: null,
} as unknown as Extract<NeedsYouItem, { kind: "post" }>;

test("a tap doesn't count right after anything on its card has changed, and not only when words were added", () => {
  const before = asShown(card);
  expect(asShown({ ...card })).toBe(before);
  // What nobody sees there
  expect(asShown({ ...card, rexSession: "s2", provider: "claude", branch: "main" })).toBe(before);
  const changes: Array<Partial<typeof card>> = [
    { images: [] },
    { images: [{ ...card.images[0]!, id: "img_2" }] },
    { images: [{ ...card.images[0]!, height: 300 }] },
    { actionUrl: null },
    { actionUrl: "https://example.org/other" },
    { message: "Run all of it?" },
    { details: "All 1,204 of them." },
    { choices: ["No", "Yes"] },
    { recommended: "Yes" },
    { actor: "somebody" },
    { state: "blocked" },
    { unreachable: true },
    { askedAnyway: "it deletes something" },
    { replies: [{ id: "r1", message: "Hm", source: "agent", author: "release", createdAt: card.createdAt } as never] },
  ];
  for (const change of changes) expect([change, asShown({ ...card, ...change } as Card)]).not.toEqual([change, before]);
});
