import { isAlwaysYes } from "../shared/always";
import { isQuestion } from "../shared/tasks";
import type { Post, Reply } from "../shared/types";

const byHuman = (r: Reply) => r.source === "human" || r.source === "cli";

/** Several picked together come with a comma between them, and a choice can have one of its own. */
const arePicked = (message: string, choices: string[]): boolean =>
  choices.some((c, i) => message === c || (message.startsWith(`${c}, `) && arePicked(message.slice(c.length + 2), choices.slice(i + 1))));

/** One tap, or several of them. */
const isChoice = ({ choices, multiSelect }: Post, message: string) =>
  multiSelect ? arePicked(message, choices) : choices.includes(message);

/** What you answered a question with last, which its row says by itself. */
const answerTo = (p: Post): Reply | undefined => (isQuestion(p) ? p.replies.findLast(byHuman) : undefined);

/** What people and agents wrote on a post. Answering its question is not a comment. */
export function commentsOn(p: Post): Reply[] {
  const answer = answerTo(p);
  if (!answer) return p.replies;
  return p.replies.filter((r) => r !== answer && !(byHuman(r) && (isAlwaysYes(r) || isChoice(p, r.message))));
}

/** What shows under a post in the feed, joined to it by the line. */
export interface Under {
  /** Who wrote it, or null when it is you. */
  by: string | null;
  text: string;
  /** Your answer to a question, or what Board answers for you. Anything else is a comment. */
  answer?: "yours" | "always";
}

/**
 * The end of what you and its agent said to each other on a post, or on what is folded into it. What agents
 * write among themselves stays behind the number.
 */
export function lastBetweenYou(posts: Post[]): Under | null {
  const yours = posts.flatMap((p) => p.replies.filter(byHuman).map((r) => ({ p, r })));
  const { p, r } = yours.reduce<(typeof yours)[number] | undefined>((last, x) => (!last || x.r.createdAt >= last.r.createdAt ? x : last), undefined) ?? {};
  if (!p || !r) return null;
  if (isQuestion(p)) return { by: null, text: r.message, answer: isAlwaysYes(r) ? "always" : "yours" };
  const last = p.replies.at(-1)!;
  return { by: byHuman(last) ? null : last.author, text: last.message };
}
