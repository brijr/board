import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import type { AnswerTarget } from "../src/web/api";
import { useUndoableActions } from "../src/web/hooks";
import { addNotice, allNotices, dropNotice, say, seeLost, topNotice } from "../src/web/notices";

afterEach(() => {
  for (const { id } of allNotices()) dropNotice(id);
});
const shown = () => topNotice()?.text;

test("the header says one thing at a time, the most pressing first", () => {
  const update = addNotice({ kind: "update", text: "Update ready" });
  expect(shown()).toBe("Update ready");
  say("Copied");
  expect(shown()).toBe("Copied");
  addNotice({ kind: "lost", text: "Not sent", lost: { why: "It is closed.", typed: false } });
  expect(shown()).toBe("Not sent");
  const undo = addNotice({ kind: "undo", text: "Answered “Yes”" });
  expect(shown()).toBe("Answered “Yes”");

  // Each is still there once the one before it has gone
  dropNotice(undo);
  expect(shown()).toBe("Not sent");
  seeLost();
  expect(shown()).toBe("Copied");
  // The page keeps what didn't get there until you clear it
  expect(allNotices().filter((n) => n.lost)).toHaveLength(1);
  say("Asked again");
  expect(allNotices().filter((n) => n.kind === "said").map((n) => n.text)).toEqual(["Asked again"]);
  dropNotice(allNotices().find((n) => n.kind === "said")!.id);
  expect(shown()).toBe("Update ready");
  dropNotice(update);
  expect(shown()).toBeUndefined();
});

test("after several quick answers each can be taken back, the last one first", () => {
  const undone: string[] = [];
  let actions!: ReturnType<typeof useUndoableActions>;
  renderToString(createElement(() => ((actions = useUndoableActions(() => {}, (id) => undone.push(id))), null)));
  const answer = (id: string) => {
    const to: AnswerTarget = { kind: "post", postId: id, resolve: true, seen: { replies: [], open: true } };
    actions.send({ id, label: `Answered “${id}”`, about: "", to, text: id });
  };
  for (const id of ["one", "two", "three"]) answer(id);
  expect(shown()).toBe("Answered “three”");
  topNotice()!.action!.run();
  expect(shown()).toBe("Answered “two”");
  // The key does the same
  actions.undo();
  expect(shown()).toBe("Answered “one”");
  topNotice()!.action!.run();
  expect(undone).toEqual(["three", "two", "one"]);
  expect(allNotices()).toEqual([]);
});

// Something that comes up by itself belongs in the header. It must never lie over a question
test("nothing floats over the page but its own bars, and what you open yourself", () => {
  const web = path.join(import.meta.dir, "../src/web");
  const floats = readdirSync(web, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".tsx"))
    .filter((file) => /"[^"\n]*(?<![\w-])(fixed|sticky)(?![\w-])[^"\n]*"/.test(readFileSync(path.join(web, file), "utf8")))
    .map((file) => path.basename(file));
  // BoardMotion's are rows on their way out, which no finger can hit
  expect(floats.sort()).toEqual(["App.tsx", "BoardMotion.tsx", "PostPage.tsx", "ReplySheet.tsx", "TabBar.tsx", "dialog.tsx", "sheet.tsx"]);
  const app = readFileSync(path.join(web, "App.tsx"), "utf8");
  // The header, and the arrow you pull down yourself
  expect(app.match(/"[^"\n]*(?<![\w-])(fixed|sticky)(?![\w-])[^"\n]*"/g)).toHaveLength(2);
});
