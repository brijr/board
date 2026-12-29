import { isTask } from "../shared/tasks";
import type { NeedsYouItem, Post } from "../shared/types";
import { isUndelivered } from "./fold";

type Question = Extract<NeedsYouItem, { kind: "post" }>;

/** A question that can wait, because its agent said so or you put it off. It has a card like any other. */
export type Later = Omit<Question, "state"> & {
  state: "todo";
  /** What you wrote on it didn't reach its agent, and can be sent again. */
  notSent?: boolean;
};

export type Card = NeedsYouItem | Later;

const asLater = (p: Post): Later => ({
  ...p,
  // The same as while it was a question, so its card moves when you put it off
  id: `post:${p.id}`,
  kind: "post",
  postId: p.id,
  state: "todo",
  actor: p.agent,
  title: p.topic || p.repo || p.agent,
  t3Url: p.t3Url ?? null,
  notSent: p.canNudge && !p.delivering && isUndelivered(p),
});

/** The questions among what the board has to do, and those put off a moment ago that it doesn't have there yet. The oldest first. */
export function laterFrom(todos: Post[], putOff: Question[]): Later[] {
  const byId = new Map<string, Later>();
  for (const q of putOff) byId.set(q.id, { ...q, state: "todo", alwaysKind: undefined, askedAnyway: undefined });
  for (const p of todos) if (!isTask(p)) byId.set(`post:${p.id}`, asLater(p));
  return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
