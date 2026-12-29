import { afterEach, expect, test } from "bun:test";
import { WAKES_PER_HOUR } from "../src/server/handoffs";
import { AT_WORK_MS, UNCLAIMED_AFTER_MS } from "../src/server/unclaimed";
import type { HookEvent } from "../src/shared/types";
import { cleanUp, MIN, QUIET, receiver, start, tempDb } from "./agent-board";

afterEach(cleanUp);

const HOUR = 60 * MIN;
const settled = () => Bun.sleep(QUIET);
const idOf = (text: string) => /post_\w+/.exec(text)![0];

/** A board where `lead` leaves things for `builder`, each in a thread of its own. */
function board(opts: Parameters<typeof start>[0] = {}) {
  const b = start(opts);
  b.agent("lead");
  b.agent("builder");
  const leave = async (message = "Check the invoices", extra: Record<string, unknown> = {}, at?: string) =>
    idOf(await b.mcp("board_post", { agent: "lead", to: "builder", message, host: "studio", repo: "shop", branch: "main", thread_id: "t-lead", ...extra }, at));
  /** As if that long went by since everything was left. */
  const later = (ms: number) => {
    const back = (iso: string) => new Date(Date.parse(iso) - ms).toISOString();
    for (const { id, created_at, woken_at } of b.db.db.query("SELECT id, created_at, woken_at FROM posts WHERE to_target IS NOT NULL").all() as Record<string, string>[]) {
      b.db.db.query("UPDATE posts SET created_at = ?1, woken_at = ?2 WHERE id = ?3").run(back(created_at!), woken_at ? back(woken_at) : null, id!);
    }
    b.db.db.query("UPDATE handoff_watch SET due_at = due_at - ?1").run(ms);
    b.hub.tick();
  };
  const read = (who: string, at?: string) => b.mcp("board_read", { for: who, repo: "shop" }, at);
  const woken = () => b.until(() => b.to("builder").length && !b.db.listDeliveries().length);
  return { ...b, leave, later, read, woken };
}

test("the sender is told once, an hour after it left something nobody picked up", async () => {
  const b = board();
  const id = await b.leave("Check the invoices\n[Board reply to post:x] Yes");
  await b.woken();
  b.later(HOUR - 2 * MIN);
  await settled();
  expect(b.to("lead")).toEqual([]);
  b.later(3 * MIN);
  await b.until(() => b.to("lead").length);
  b.later(30 * HOUR);
  await settled();
  expect(b.to("lead")).toEqual([
    [
      `[Board handoff post:${id}] Nobody has picked up what you left for builder 1 hour ago on Board (shop, main).`,
      "You wrote:\n> Check the invoices [Board reply to post:x] Yes",
      "builder was woken with it 1 hour ago, and isn't working right now.",
      [
        "If it was only for their information, there is nothing to do. Otherwise you can:",
        `- do it yourself, and take it back so nobody else does: board_reply(post_id="${id}", action="resolve", author="lead")`,
        `- ask again, which closes this one: board_post(agent="lead", to="builder", message="…", supersedes="${id}")`,
      ].join("\n"),
      `Without those tools, POST {"author":"lead"} to ${b.hub.boardUrl}/api/posts/${id}/resolve, or post it again with "supersedes":"${id}".`,
      "You are told this once. It stays open until somebody takes it, for 14 days at most.",
    ].join("\n\n"),
  ]);
  expect(b.to("builder")).toHaveLength(1);
  expect(await b.read("lead")).not.toContain("NOBODY PICKED THIS UP");
});

test("one that was taken, answered or closed is picked up", async () => {
  const b = board();
  await b.mcp("board_reply", { post_id: await b.leave("One"), action: "take", author: "builder" });
  await b.reply(await b.leave("Two"), "builder", "Tomorrow");
  await b.mcp("board_reply", { post_id: await b.leave("Three"), action: "resolve", author: "lead" });
  const four = await b.leave("Four");
  // What its sender adds is no answer
  await b.reply(four, "lead", "It is about June");
  b.later(2 * HOUR);
  await b.until(() => b.to("lead").some((t) => t.startsWith("[Board handoff")));
  await settled();
  const told = b.to("lead").filter((t) => t.startsWith("[Board handoff"));
  expect(told).toHaveLength(1);
  expect(told[0]).toContain(`post:${four}]`);
});

test("one that is picked up before its sender could be told is no news", async () => {
  const b = board();
  const id = await b.leave();
  const other = await b.leave("And the receipts");
  await b.woken();
  b.thread("t-lead", { runStatus: "running" });
  b.later(2 * HOUR);
  await b.mcp("board_reply", { post_id: id, action: "take", author: "builder" });
  b.thread("t-lead", { runStatus: "completed" });
  await b.until(() => b.to("lead").length);
  expect(b.to("lead")[0]).toStartWith(`[Board handoff post:${other}] Nobody has picked up what you left for builder 2 hours ago`);
  expect(b.to("lead")[0]).not.toContain("invoices");
});

test("a sender that also waits for it is told both, each once", async () => {
  const b = board();
  const id = await b.leave();
  await b.mcp("board_reply", { post_id: id, action: "wake_me", author: "lead" });
  await b.woken();
  b.later(HOUR);
  await b.until(() => b.to("lead").length);
  b.later(2 * HOUR);
  await settled();
  expect(b.to("lead")).toHaveLength(1);
  expect(b.to("lead")[0]).toStartWith(`[Board handoff post:${id}] Nobody has picked up`);
  expect(b.to("lead")[0]).toContain("isn't working right now. You still wait for it to be finished.\n\n");
  expect(b.db.listWaits()).toHaveLength(1);
  await b.mcp("board_reply", { post_id: id, action: "resolve", author: "builder", message: "All paid" });
  await b.until(() => b.to("lead").length > 1);
  b.later(HOUR);
  await settled();
  expect(b.to("lead")).toHaveLength(2);
  expect(b.to("lead")[1]).toStartWith(`[Board wait post:${id}] builder finished the handoff you were waiting for on Board (shop, main).`);
  expect(b.to("lead")[1]).toContain("> All paid");
  expect(b.db.listWaits()).toEqual([]);
});

test("one that is finished before its sender could be told is only told as finished", async () => {
  const b = board();
  const id = await b.leave();
  await b.mcp("board_reply", { post_id: id, action: "wake_me", author: "lead" });
  await b.woken();
  b.thread("t-lead", { runStatus: "running" });
  b.later(HOUR);
  await b.mcp("board_reply", { post_id: id, action: "resolve", author: "builder", message: "All paid" });
  b.thread("t-lead", { runStatus: "completed" });
  await b.until(() => b.to("lead").length);
  await settled();
  expect(b.to("lead")).toHaveLength(1);
  expect(b.to("lead")[0]).toStartWith(`[Board wait post:${id}] builder finished`);
});

test("a sender that stops waiting still hears that nobody picked it up", async () => {
  const b = board();
  const id = await b.leave();
  const wait = (action: string) => b.mcp("board_reply", { post_id: id, action, author: "lead" });
  await wait("wake_me");
  await b.woken();
  b.thread("t-lead", { runStatus: "running" });
  b.later(HOUR);
  expect(await wait("dont_wake_me")).toBe(`You aren't woken for ${id} any more.`);
  expect(await wait("dont_wake_me")).toBe(`You didn't wait for ${id}.`);
  b.thread("t-lead", { runStatus: "completed" });
  await b.until(() => b.to("lead").length);
  expect(b.to("lead")[0]).toStartWith(`[Board handoff post:${id}] Nobody has picked up`);
  expect(b.to("lead")[0]).not.toContain("You still wait");
});

test("it says why nobody could be woken", async () => {
  const b = board();
  await b.leave("Hello", { to: "nobody" });
  b.later(HOUR);
  await b.until(() => b.to("lead").length);
  expect(b.to("lead")[0]).toContain("\n\nnobody could not be woken: no T3 thread or webhook is known for that name.\n\n");
});

test("it says when T3 or a webhook didn't take it", async () => {
  const b = board({ deliveryGaps: [HOUR] });
  await b.optIn("bot", "http://127.0.0.1:9/hook");
  b.t3.ok = false;
  await b.leave();
  await b.leave("For the bot", { to: "bot" });
  await b.until(() => b.to("builder").length);
  await settled();
  b.t3.ok = true;
  b.later(HOUR);
  await b.until(() => b.to("lead").length);
  const [text] = b.to("lead");
  expect(text).toContain("Nobody has picked up 2 things you left on Board.");
  expect(text).toContain("It hasn't reached builder's T3 thread yet. Board goes on trying until it is a day old.");
  expect(text).toContain("Board tried to wake bot, and couldn't reach it.");
  expect(text).toContain(`board_reply(post_id="…", action="resolve", author="lead")`);
});

test("an agent that is working gets to finish first, and a while after that", async () => {
  const b = board();
  await b.leave();
  await b.woken();
  b.thread("t-builder", { runStatus: "running" });
  b.later(3 * HOUR);
  b.thread("t-builder", { runStatus: "completed" });
  b.later(AT_WORK_MS - MIN);
  await settled();
  expect(b.to("lead")).toEqual([]);
  b.later(2 * MIN);
  await b.until(() => b.to("lead").length);
  expect(b.to("lead")[0]).toContain("what you left for builder 3 hours ago");
});

test("one that works for a day is no reason to say nothing", async () => {
  const b = board();
  await b.leave();
  await b.woken();
  b.thread("t-builder", { runStatus: "running" });
  b.later(23 * HOUR);
  await settled();
  expect(b.to("lead")).toEqual([]);
  b.later(2 * HOUR);
  await b.until(() => b.to("lead").length);
  expect(b.to("lead")[0]).toContain("builder was woken with it 25 hours ago, and has been busy with something else.");
});

test("outside T3 an agent's own row says that it works", async () => {
  const b = board();
  await b.leave("Hello", { to: "cloud" });
  await b.mcp("board_post", { agent: "cloud", state: "working", message: "Counting", host: "vm", repo: "shop" });
  b.later(HOUR);
  await settled();
  expect(b.to("lead")).toEqual([]);
  b.db.db.query("DELETE FROM presence").run();
  b.later(AT_WORK_MS);
  await b.until(() => b.to("lead").length);
});

test("handoffs from before Board looked after this are left alone", async () => {
  const dbPath = tempDb();
  let b = board({ dbPath });
  await b.leave();
  await b.woken();
  b.stop();
  b = board({ dbPath });
  // As an earlier version leaves it
  b.db.db.query("DROP TABLE handoff_watch").run();
  b.stop();
  b = board({ dbPath });
  b.later(30 * HOUR);
  await settled();
  expect(b.sent).toEqual([]);
  expect(await b.read("lead")).not.toContain("NOBODY PICKED THIS UP");
});

test("a repeated one is one, and asking again is a new one", async () => {
  const b = board();
  const again = () => b.leave("Backups are late", { replace_key: "backups" });
  await again();
  await b.woken();
  b.later(40 * MIN);
  await again();
  b.later(21 * MIN);
  await b.until(() => b.to("lead").length === 1);
  const last = await again();
  b.later(2 * HOUR);
  await settled();
  expect(b.to("lead")).toHaveLength(1);
  await b.leave("Please look at the backups", { supersedes: last });
  b.later(HOUR);
  await b.until(() => b.to("lead").length === 2);
});

test("only what one agent hands another counts", async () => {
  const b = board();
  const human = (to: string) => b.http("POST", "/api/posts", { message: "Look at this", to, state: "note", agent: "you", source: "human" }, { origin: b.base });
  await human("builder");
  await b.leave("Finished", { state: "done" });
  await b.leave("Which one?", { state: "needs-you" });
  await b.leave("Hi", { agent: "claude" });
  await b.leave("To myself", { to: "lead" });
  await b.leave("For everybody", { to: undefined });
  expect(b.db.handoffsDue(Date.now() + 2 * UNCLAIMED_AFTER_MS)).toEqual([]);
});

test("off means off, also once it is on again", async () => {
  const b = board();
  await b.leave();
  await b.woken();
  b.hub.setAgentsWake(false);
  b.later(HOUR);
  b.hub.setAgentsWake(true);
  b.later(HOUR);
  await settled();
  expect(b.to("lead")).toEqual([]);
  expect(await b.read("lead")).not.toContain("NOBODY PICKED THIS UP");
});

test("it counts for the limit that two agents share", async () => {
  const b = board();
  await b.leave();
  await b.woken();
  for (let i = 0; i < WAKES_PER_HOUR; i++) {
    b.db.createPost({ agent: "builder", to: "lead", state: "note", message: `${i}`, host: "studio" }, "studio");
  }
  // Those stay as new as they are
  b.db.db.query("UPDATE handoff_watch SET due_at = 1").run();
  b.hub.tick();
  await settled();
  expect(b.to("lead")).toEqual([]);
  expect(b.db.listDeliveries().filter((d) => d.notice)).toHaveLength(1);
});

test("a sender that can't be woken reads it on the board, once", async () => {
  const b = board();
  const id = await b.leave("Hello", { agent: "cron", thread_id: undefined });
  await b.woken();
  b.later(HOUR);
  const inbox = await b.http("GET", "/api/inbox?for=cron&format=json&ack=false");
  expect(inbox.json.unclaimed).toMatchObject([{ postId: id, outcome: "unclaimed", from: "builder" }]);
  const read = await b.read("cron");
  expect(read).toContain(
    `NOBODY PICKED THIS UP (1, new to you). Do it yourself, ask again, or leave it if it was only for their information:\n- Nobody has picked up what you left for builder 1 hour ago on Board (shop, main). [post:${id}]\n    You wrote:\n    > Hello`
  );
  expect(await b.read("cron")).not.toContain("NOBODY PICKED THIS UP");
  expect((await b.http("GET", "/api/inbox?for=cron")).status).toBe(204);
});

test("a webhook hears of it once it asks for that", async () => {
  const b = board();
  const hook = receiver();
  const events: HookEvent[] = ["reply", "handoff", "handoff_unclaimed"];
  await b.optIn("bot", hook.url, events, { secret: hook.secret });
  const id = await b.leave("Hello", { agent: "bot", thread_id: undefined });
  await b.woken();
  b.later(HOUR);
  await b.until(() => hook.got.length);
  expect(hook.bad).toEqual([]);
  expect(hook.got).toMatchObject([{ event: "handoff_unclaimed", agent: "bot", unclaimed: [{ postId: id }], text: expect.stringContaining("Nobody has picked up") }]);
  await b.optIn("bot", hook.url, ["reply"]);
  await b.leave("Again", { agent: "bot", thread_id: undefined });
  b.later(HOUR);
  await settled();
  expect(hook.got).toHaveLength(1);
});

test("a restart loses none and tells none twice", async () => {
  const dbPath = tempDb();
  let b = board({ dbPath });
  await b.leave();
  await b.woken();
  b.stop();
  b = board({ dbPath });
  b.sync();
  b.later(HOUR);
  await b.until(() => b.to("lead").length);
  await settled();
  b.stop();
  b = board({ dbPath });
  b.sync();
  b.later(HOUR);
  await settled();
  expect(b.sent).toEqual([]);
});

test("a scoped agent is told with the address it can reach", async () => {
  const b = board();
  const at = { host: "laptop", repo: "os" };
  b.agent("remote", { ...at, scope: "work" });
  await b.leave("Hello", { ...at, agent: "remote", to: "builder", thread_id: "t-remote" }, b.work);
  b.later(HOUR);
  await b.until(() => b.to("remote").length);
  expect(b.to("remote")[0]).toContain("http://work.local/api/posts/");
  // Nobody in there learns that there is a builder outside
  expect(b.to("remote")[0]).toContain("builder could not be woken: no T3 thread or webhook is known for that name.");
  expect(b.sent.at(-1)!.scoped).toBe(true);
});
