import { type ChangeAsk, CONFIRM, type DeviceAsk } from "../shared/devices";
import { isTask } from "../shared/tasks";
import type { NeedsYouItem, Post } from "../shared/types";
import { isUndelivered } from "./fold";

type Asked = Extract<NeedsYouItem, { kind: "post" }>;

/** A question that can wait, because its agent said so or you put it off. It has a card like any other. */
export type Later = Omit<Asked, "state"> & {
  state: "todo";
  /** What you wrote on it didn't reach its agent, and can be sent again. */
  notSent?: boolean;
};

export type Question = NeedsYouItem | Later;

/** Something to confirm on this device: that a browser is yours, or what one of them wants to change. */
export interface Confirm {
  id: string;
  kind: "confirm";
  state: "needs-you";
  ask: DeviceAsk | ChangeAsk;
}

export type Card = Question | Confirm;

/** The newest first, since that is the one you just started. */
export const confirmsFrom = (asks: Array<DeviceAsk | ChangeAsk>): Confirm[] =>
  asks
    .map((ask): Confirm => ({ id: `${CONFIRM}${ask.id}`, kind: "confirm", state: "needs-you", ask }))
    .sort((a, b) => b.ask.until.localeCompare(a.ask.until));

/**
 * All cards in the order they wait. What there is to confirm comes next, since it is soon over. In a list it would push
 * the others away from a finger there, so it goes last, unless it is in `first`.
 */
export const inOrder = (questions: Question[], confirms: Confirm[], listed: boolean, first: readonly string[]): Card[] =>
  listed
    ? [...confirms.filter((c) => first.includes(c.id)), ...questions, ...confirms.filter((c) => !first.includes(c.id))]
    : [...confirms, ...questions];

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
export function laterFrom(todos: Post[], putOff: Asked[]): Later[] {
  const byId = new Map<string, Later>();
  for (const q of putOff) byId.set(q.id, { ...q, state: "todo", alwaysKind: undefined, askedAnyway: undefined });
  for (const p of todos) if (!isTask(p)) byId.set(`post:${p.id}`, asLater(p));
  return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * What a card has on it, down to its answers. Another one means that something there has moved or says something else,
 * so a tap that was on its way was meant for what was there before.
 */
export function asShown(card: Card): string {
  if (card.kind === "confirm") return card.id;
  const { id, state, repo, actor, host, title, message } = card;
  const its =
    card.kind === "post"
      ? [card.details, card.choices, card.recommended, card.images.map((i) => [i.id, i.width, i.height]), card.actionUrl, card.unreachable, card.askedAnyway, card.replies.length]
      : card.kind === "t3-question" ? [card.choices] : [card.details];
  return JSON.stringify([id, state, repo, actor, host, title, message, ...its]);
}
