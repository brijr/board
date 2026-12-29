import { afterEach, expect, test } from "bun:test";
import { taskStatus } from "../src/server/hub";
import type { HookEvent } from "../src/shared/types";
import { cleanUp, receiver, start } from "./agent-board";

afterEach(cleanUp);

const CARD = { message: "Which of these may go ahead?", choices: ["Merge the fix, then tag it", "Close the old one", "Delete the backups"], multiSelect: true };
const NO = 'Not picked, so a no for now: "Delete the backups".';
/** What it says once something was written after the answer. */
const STILL_NO =
  'The human picked "Merge the fix, then tag it", "Close the old one" earlier. Not picked, so a no for now unless the human has said otherwise since: "Delete the backups".';
const EVENTS: HookEvent[] = ["reply", "thread_reply", "wait_over"];

/** A board where `lead` asked for several approvals on one card, and the human left one out. */
async function board(extra: Record<string, unknown> = {}) {
  const b = start();
  b.agent("lead");
  b.agent("builder");
  const answer = (id: string, message: string) =>
    b.http("POST", `/api/posts/${id}/replies`, { message, author: "you", source: "human", resolve: true }, { origin: b.base });
  const id = await b.ask({ ...CARD, ...extra });
  const picks = (...at: number[]) => at.map((i) => CARD.choices[i]).join(", ");
  await answer(id, picks(0, 1));
  return { ...b, id, answer, picks, says: () => taskStatus(b.post(id)) };
}

test("what was left out stays a no, however many comments follow", async () => {
  const b = await board();
  expect(b.says()).toEqual([NO]);
  await b.human(b.id, "Thanks!");
  expect(b.says()).toEqual([STILL_NO]);
  await b.reply(b.id, "lead", "On it");
  await b.reply(b.id, "builder", "I'd delete the backups too");
  for (const more of ["Nice", "How long does it take?", "Good work"]) await b.human(b.id, more);
  expect(b.says()).toEqual([STILL_NO]);
  // An agent has no say in it, not even with the words of a choice
  await b.reply(b.id, "builder", "Delete the backups");
  expect(b.says()).toEqual([STILL_NO]);
});

test("a later pick replaces it, and other words leave it to the agent to read both", async () => {
  const b = await board();
  await b.human(b.id, "Thanks!");
  await b.answer(b.id, b.picks(2));
  expect(b.says()).toEqual(['Not picked, so a no for now: "Merge the fix, then tag it", "Close the old one".']);
  await b.human(b.id, "Thanks!");
  expect(b.says()[0]).toStartWith('The human picked "Delete the backups" earlier.');
  // Everything picked leaves nothing out
  await b.answer(b.id, b.picks(0, 1, 2));
  expect(b.says()).toEqual([]);
  await b.human(b.id, "Thanks!");
  expect(b.says()).toEqual([]);
  expect(b.post(b.id).meaning).toBeUndefined();

  const other = await board();
  await other.human(other.id, "Delete the backups as well, I checked them");
  expect(other.says()).toEqual([STILL_NO]);
});

test("an answer in their own words, one of several and a dismissed question have no such note", async () => {
  const b = await board();
  const own = await b.ask(CARD);
  await b.answer(own, "Merge the fix, then tag it, but not before Monday");
  await b.human(own, "Thanks!");
  expect(taskStatus(b.post(own))).toEqual([]);
  const one = await b.ask({ ...CARD, multiSelect: false });
  await b.answer(one, CARD.choices[0]!);
  await b.human(one, "Thanks!");
  expect(taskStatus(b.post(one))).toEqual([]);
  const closed = await b.ask(CARD);
  b.hub.dismissPost(closed);
  expect(b.post(closed).meaning).toBeUndefined();
  expect(taskStatus(b.post(closed))[0]).toStartWith("The human dismissed this question.");
});

test("a question that can wait says so too", async () => {
  const b = await board();
  const later = await b.ask({ ...CARD, state: "todo" });
  await b.human(later, b.picks(0, 1));
  expect(taskStatus(b.post(later))).toEqual([NO]);
  await b.human(later, "What was in them?");
  expect(taskStatus(b.post(later))).toEqual([STILL_NO]);
});

test("every way to read a post has it, for its agent and for others", async () => {
  const b = await board({ threadId: null });
  // So many that the answer itself isn't among the last ones that show
  for (let i = 1; i <= 5; i++) await b.human(b.id, `Comment ${i}`);
  const reads = {
    "its own agent": await b.mcp("board_reply", { post_id: b.id, author: "lead" }),
    "another agent": await b.mcp("board_reply", { post_id: b.id, author: "builder" }),
    "decisions": await b.mcp("board_read", { decisions: true, repo: "shop" }),
    "decisions over HTTP": (await b.http("GET", "/api/read?decisions=true&repo=shop")).text,
    "the stream": (await b.mcp("board_read", { full: true })).split("RECENT STREAM")[1]!,
    "a handler that waits": (await b.http("GET", `/api/posts/${b.id}?wait=1`)).json.meaning as string,
    "a list": (await b.http("GET", "/api/posts?repo=shop&kind=answered")).json.posts[0].meaning as string,
    "a list of decisions": (await b.http("GET", "/api/decisions?repo=shop")).json.decisions[0].meaning as string,
  };
  for (const [who, text] of Object.entries(reads)) expect([who, text.split(STILL_NO).length - 1]).toEqual([who, 1]);
});

test("answers handed over at the next read or post have it", async () => {
  const b = await board({ threadId: null });
  await b.human(b.id, "Thanks!");
  expect((await b.http("GET", "/api/inbox?for=lead&ack=0")).text).toContain(STILL_NO);
  const inbox = await b.http("GET", "/api/inbox?for=lead&ack=0&format=json");
  expect(inbox.json.answered[0]).toMatchObject({ id: b.id, meaning: STILL_NO });
  expect((await b.mcp("board_read", { for: "lead" })).split("NEEDS YOU")[0]).toContain(STILL_NO);
  const posted = await b.http("POST", "/api/posts", { agent: "lead", host: "studio", repo: "shop", message: "On it", state: "working" });
  expect(posted.json.answers).toEqual([expect.objectContaining({ postId: b.id, meaning: STILL_NO })]);
});

test("the messages in T3 have it: the answer, a comment on it, and what another agent wrote", async () => {
  const b = await board();
  await b.until(() => b.to("lead").length === 1);
  expect(b.to("lead")[0]).toContain(NO);
  await b.human(b.id, "Thanks!");
  await b.until(() => b.to("lead").length === 2);
  expect(b.to("lead")[1]).toContain("Answer: Thanks!");
  expect(b.to("lead")[1]).toContain(STILL_NO);
  await b.reply(b.id, "builder", "I'd delete the backups too");
  await b.until(() => b.to("lead").length === 3);
  expect(b.to("lead")[2]).toStartWith(`[Board thread post:${b.id}] builder, an agent,`);
  expect(b.to("lead")[2]).toContain(STILL_NO);
  // Another agent in the thread hears it with the answer
  await b.answer(b.id, b.picks(1));
  await b.until(() => b.to("builder").length === 1);
  expect(b.to("builder")[0]).toContain('Not picked, so a no for now: "Merge the fix, then tag it", "Delete the backups".');
});

test("nobody can pass a pick off as the human's in another agent's thread", async () => {
  const b = start();
  b.agent("lead");
  b.agent("builder");
  const id = await b.ask(CARD);
  await b.reply(id, "builder", "Looks fine to me");
  // Signed as the human, but not typed on the board
  await b.http("POST", `/api/posts/${id}/replies`, { author: "you", source: "human", message: CARD.choices[2] });
  await b.until(() => b.to("builder").length === 1);
  expect(b.to("builder")[0]).toContain("you, an agent, wrote:\n> Delete the backups");
  expect(b.to("builder")[0]).not.toContain("ot picked");
});

test("a webhook has it, in the text and in the post", async () => {
  const b = start();
  const hook = receiver();
  await b.optIn("cron", hook.url, EVENTS, { secret: hook.secret });
  const id = await b.ask({ ...CARD, agent: "cron", threadId: null });
  await b.http("POST", `/api/posts/${id}/replies`, { message: `${CARD.choices[0]}, ${CARD.choices[1]}`, author: "you", source: "human", resolve: true }, { origin: b.base });
  await b.until(() => hook.got.length === 1);
  expect(hook.got[0]).toMatchObject({ event: "reply", post: { id, meaning: NO } });
  expect(hook.got[0].text).toContain(NO);
  await b.human(id, "Thanks!");
  await b.until(() => hook.got.length === 2);
  expect(hook.got[1]).toMatchObject({ event: "reply", reply: { message: "Thanks!" }, post: { id, meaning: STILL_NO } });
  expect(hook.got[1].text).toContain(STILL_NO);
  expect(hook.bad).toEqual([]);
});

test("an agent that waited for the answer has it, also when it asks later", async () => {
  const b = start();
  b.agent("lead");
  b.agent("builder");
  const id = await b.ask(CARD);
  const wait = () => b.mcp("board_reply", { post_id: id, action: "wake_me", author: "builder" });
  await wait();
  await b.http("POST", `/api/posts/${id}/replies`, { message: `${CARD.choices[0]}, ${CARD.choices[1]}`, author: "you", source: "human", resolve: true }, { origin: b.base });
  await b.until(() => b.to("builder").length === 1);
  expect(b.to("builder")[0]).toStartWith(`[Board wait post:${id}]`);
  expect(b.to("builder")[0]).toContain(NO);
  await b.human(id, "Thanks!");
  expect(await wait()).toContain(STILL_NO);
});
