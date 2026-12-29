import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { startBoardServer } from "../src/server";
import type { NeedsYouItem, Post } from "../src/shared/types";
import { laterFrom } from "../src/web/cards";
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
