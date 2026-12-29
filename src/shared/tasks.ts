import type { Post, Reply } from "./types";

/** An agent's title is one short line. What the human types themselves can be longer. */
export const TASK_LIMITS = { title: 200, ownTitle: 2000, instructions: 10_000 };

/**
 * Something only the human can do, left by an agent or by themselves. With answers to pick from it is
 * a question that can wait, and so is one they saved for later: those stay cards.
 */
export const isTask = (p: Pick<Post, "state" | "deferred">): boolean => p.state === "todo" && !p.deferred;
/** One the human wrote down for themselves, which is nobody else's business. */
export const isOwnTask = (p: Pick<Post, "state" | "agent">): boolean =>
  p.state === "todo" && p.agent.trim().toLowerCase() === "you";

/** Something the human is asked, whether it waits in the stack or was saved for later. They can answer it, or dismiss it. */
export const isQuestion = (p: Pick<Post, "state" | "deferred">): boolean =>
  p.state === "needs-you" || p.state === "blocked" || (p.state === "todo" && p.deferred === true);

/** What the human can tap on a task. Its agent is told what each one means. */
export const DONE = "Done";
export const YOU_DO_IT = "You do it";
/** Leaves the card open, and can't be sent again until its agent has written back. */
export const STILL_NEEDED = "Still needed?";
/** They took back that it was done, and it is on their list again. */
export const NOT_DONE = "Not done yet";
const TAPS = new Set([DONE, YOU_DO_IT, STILL_NEEDED, NOT_DONE]);

/** Whether the human said this with a tap on the task. That is for whoever left it, and nobody else in its thread. */
export const isTap = (p: Pick<Post, "state" | "deferred">, { source, message }: Pick<Reply, "source" | "message">): boolean =>
  isTask(p) && (source === "human" || source === "cli") && TAPS.has(message);

/** Whether a closed task was done, by the human or by the agent that left it. Otherwise it was taken back. */
export function wasDone({ agent, resolvedAt, resolvedBy, replies }: Pick<Post, "agent" | "resolvedAt" | "resolvedBy" | "replies">): boolean {
  if (!resolvedAt || !resolvedBy) return false;
  const by = resolvedBy.toLowerCase();
  return (
    by === "you" ||
    replies.some((r) => (r.source === "human" || r.source === "cli") && r.author === resolvedBy) ||
    (by === agent.toLowerCase() && replies.at(-1)?.message === DONE)
  );
}

/** The human's last word on a post, unless its agent has written back since. */
export function lastWord({ agent, replies }: Pick<Post, "agent" | "replies">): Reply | null {
  const byAgent = (r: Reply) => r.author.toLowerCase() === agent.toLowerCase();
  const last = replies.findLast((r) => r.source === "human" || r.source === "cli" || byAgent(r));
  return last && !byAgent(last) ? last : null;
}
