import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { ALWAYS_AUTHOR } from "../src/shared/always";
import { NOT_YOURS } from "../src/shared/devices";
import type { Post, Reply } from "../src/shared/types";
import { commentsOn, lastBetweenYou, type Under } from "../src/web/comments";
import { cleanUp, QUIET, receiver, start } from "./agent-board";

// How the page moves is worked out as it loads, which takes a browser
Object.assign(globalThis, { CSS: { supports: () => false } });
const { FeedRow } = await import("../src/web/components/Row");

afterEach(cleanUp);

let at = 0;
const says = (author: string, message: string): Reply => ({
  id: `rep_${++at}`, postId: "post_1", createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, at)).toISOString(),
  author, message, source: author === "you" || author === ALWAYS_AUTHOR ? "human" : "mcp",
});
const post = (extra: Partial<Post> = {}): Post => ({
  id: "post_1", createdAt: "2026-01-01T00:00:00.000Z", agent: "lead", source: "mcp", host: "studio", repo: "shop", branch: null,
  topic: null, to: null, state: "done", message: "Cards are live", details: null, threadId: null, choices: [], multiSelect: false,
  recommended: null, resolvedAt: null, pickup: null, nudgedAt: null, images: [], actionUrl: null, touches: [], expiresAt: null,
  resolvedBy: null, handoff: null, replies: [], ...extra,
});
const words = (p: Post) => commentsOn(p).map((r) => r.message);

// ---- What counts as a comment

test("on an update, everything people and agents wrote is a comment", () => {
  expect(commentsOn(post())).toEqual([]);
  expect(words(post({ replies: [says("you", "Love it"), says("lead", "Thanks"), says("tester", "Works")] }))).toEqual(["Love it", "Thanks", "Works"]);
});

test("answering a question is not a comment, by tap or typed, and what agents wrote on it is", () => {
  const asks = { state: "needs-you" as const, choices: ["Now", "Later"], resolvedAt: "2026-01-01T00:01:00.000Z" };
  expect(words(post({ ...asks, replies: [says("tester", "Now is quiet"), says("you", "Now")] }))).toEqual(["Now is quiet"]);
  expect(words(post({ ...asks, replies: [says("you", "On Friday")] }))).toEqual([]);
  expect(words(post({ ...asks, replies: [says(ALWAYS_AUTHOR, "Now")] }))).toEqual([]);
  // The tap isn't one either once you have said something else, and what you typed before that is
  expect(words(post({ ...asks, replies: [says("you", "Now"), says("you", "And tell the team")] }))).toEqual([]);
  expect(words(post({ ...asks, replies: [says("you", "Which team?"), says("lead", "Ours"), says("you", "Now")] }))).toEqual(["Which team?", "Ours"]);
  const several = { ...asks, choices: ["Forms", "Menus", "Tabs"], multiSelect: true };
  expect(words(post({ ...several, replies: [says("you", "Forms, Tabs"), says("you", "Start with Tabs")] }))).toEqual([]);
  // A choice can have a comma of its own
  const small = { ...asks, choices: ["Merge the fix, then deploy", "Close the old one", "Tag it"], multiSelect: true };
  const all = small.choices.join(", ");
  for (const picked of [all, "Merge the fix, then deploy, Tag it", "Tag it"]) {
    expect(words(post({ ...small, replies: [says("you", picked), says("you", "Thanks")] }))).toEqual([]);
  }
  for (const typed of ["Merge the fix", "Tag it, Close the old one", `${all}, please`]) {
    expect(words(post({ ...small, replies: [says("you", typed), says("you", "Thanks")] }))).toEqual([typed]);
  }
});

test("under a post is the end of what you and its agent said, and never what agents say among themselves", () => {
  expect(lastBetweenYou([post({ replies: [says("tester", "Works"), says("lead", "Good")] })])).toBeNull();
  expect(lastBetweenYou([post({ replies: [says("you", "Love it")] })])).toEqual({ by: null, text: "Love it" });
  expect(lastBetweenYou([post({ replies: [says("you", "Video too?"), says("lead", "Next week")] })])).toEqual({ by: "lead", text: "Next week" });
});

test("what Board can't tell is yours says so there too, and what its agent wrote after it doesn't", () => {
  const other = { ...says("you", "Ship it"), unknownDevice: true as const };
  expect(lastBetweenYou([post({ replies: [other] })])).toEqual({ by: null, text: "Ship it", unknownDevice: true });
  expect(lastBetweenYou([post({ state: "needs-you", replies: [other] })])).toEqual({ by: null, text: "Ship it", answer: "yours", unknownDevice: true });
  expect(lastBetweenYou([post({ replies: [other, says("lead", "On it")] })])).toEqual({ by: "lead", text: "On it" });
  const row = (under: Under | null) => renderToString(createElement(FeedRow, { motionId: "p", label: "Done", name: "shop", time: "now", text: "Cards are live", under, open: false, onOpenChange: () => {} }));
  expect(row(lastBetweenYou([post({ replies: [other] })]))).toContain(NOT_YOURS);
  expect(row(lastBetweenYou([post({ replies: [says("you", "Ship it")] })]))).not.toContain(NOT_YOURS);
});

test("an answer folded into the update shows as before, until you write on the update itself", () => {
  const asked = post({ id: "post_0", state: "needs-you", choices: ["Now"], replies: [says("you", "Now")] });
  expect(lastBetweenYou([post(), asked])).toEqual({ by: null, text: "Now", answer: "yours" });
  expect(lastBetweenYou([post({ state: "needs-you", replies: [says(ALWAYS_AUTHOR, "Ship it")] })])).toEqual({ by: null, text: "Ship it", answer: "always" });
  expect(lastBetweenYou([post({ replies: [says("you", "Love it")] }), asked])).toEqual({ by: null, text: "Love it" });
});

// ---- What you write on something finished reaches its agent, or the page hears that it can't

for (const [what, extra] of [
  ["a finished update", { state: "done" }],
  ["a note", { state: "note" }],
  ["progress", { state: "working" }],
  ["a handoff to another agent", { state: "note", to: "builder" }],
] as const) {
  test(`a comment on ${what} wakes the agent that posted it`, async () => {
    const b = start();
    b.agent("lead");
    const id = await b.ask(extra);
    const res = await b.human(id, "Can it do video too?");
    expect(res.status).toBe(201);
    expect(res.json.unreachable).toBeUndefined();
    await b.until(() => b.to("lead").length === 1);
    expect(b.to("lead")[0]).toContain("The human replied on your post");
    expect(b.to("lead")[0]).toContain("> Can it do video too?");
  });
}

test("the page is told when nothing can wake the agent, and the comment stays for it to read", async () => {
  const b = start();
  // Several agents go by this name, so nobody can tell which to wake
  b.agent("claude");
  const id = await b.ask({ agent: "claude", state: "done", threadId: "t-claude" });
  expect((await b.human(id, "Nice")).json).toMatchObject({ unreachable: true, replies: [{ message: "Nice" }] });
  // One that nobody has seen in T3
  const other = await b.ask({ agent: "script", state: "note", threadId: null });
  expect((await b.human(other, "Nice")).json.unreachable).toBe(true);
  await Bun.sleep(QUIET);
  expect(b.sent).toEqual([]);
  // It is about what was just written, not about the post
  expect((await b.http("GET", `/api/posts/${id}`)).json.unreachable).toBeUndefined();
});

test("another agent in the thread hearing of it doesn't count, and a webhook does", async () => {
  const b = start();
  const hook = receiver();
  b.agent("tester");
  const id = await b.ask({ agent: "script", state: "done", threadId: null });
  await b.reply(id, "tester", "Works");
  expect((await b.human(id, "Nice")).json.unreachable).toBe(true);
  await b.optIn("script", hook.url, ["thread_reply"], { secret: hook.secret });
  expect((await b.human(id, "And now?")).json.unreachable).toBeUndefined();
  await b.until(() => hook.got.length === 1);
});

test("on something you left for an agent yourself, it is that agent that counts", async () => {
  const b = start();
  b.agent("builder");
  const left = await b.http("POST", "/api/posts", { agent: "you", source: "human", state: "note", to: "builder", message: "Look at the footer" }, { origin: b.base });
  const id = left.json.id as string;
  // It is told about the note itself, and of nothing more before it has taken it
  expect((await b.human(id, "The left one")).json.unreachable).toBe(true);
  await b.mcp("board_reply", { post_id: id, action: "take", author: "builder" });
  expect((await b.human(id, "On phones")).json.unreachable).toBeUndefined();
  await b.until(() => b.to("builder").some((m) => m.includes("> On phones")));
});

test("answers to questions and agents' own replies say nothing about it", async () => {
  const b = start();
  const id = await b.ask({ agent: "claude", threadId: null });
  expect((await b.human(id, "Per key")).json.unreachable).toBeUndefined();
  const done = await b.ask({ agent: "claude", state: "done", threadId: null });
  const said = await b.http("POST", `/api/posts/${done}/replies`, { author: "tester", message: "Works" });
  expect(said.json.unreachable).toBeUndefined();
  expect(said.json.hints).toEqual(["Not woken: @claude (several agents go by that name). The reply stays on the board for them."]);
});
