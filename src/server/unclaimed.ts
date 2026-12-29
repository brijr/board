import type { Post } from "../shared/types";
import { oneLine } from "./handoffs";
import { quoted } from "./thread-replies";
import { short, type NoticeItem } from "./waits";

const MINUTE = 60_000;
/** Of those that agents pick up, nearly all are taken within minutes, and 99 in 100 within this. */
export const UNCLAIMED_AFTER_MS = 60 * MINUTE;
/** An agent that just stopped working may be about to take it. */
export const AT_WORK_MS = 15 * MINUTE;
/** However long it works, its sender is told by then. */
export const AT_WORK_MOST_MS = 24 * 60 * MINUTE;

/** Whether nobody did anything with a handoff. What its sender adds to it doesn't count. */
export const isUnclaimed = (post: Post): boolean =>
  post.handoff?.status === "open" && post.replies.every((r) => r.author.toLowerCase() === post.agent.toLowerCase());

/** What is known about why nobody has it. */
export interface Unclaimed {
  /** Why its agent couldn't be woken, as its sender was told. */
  why: string | null;
  /** Board is still trying to get it to the agent's thread. */
  underWay: boolean;
  atWork: boolean;
  /** Its sender asked to be woken once it is over, which goes on. */
  waits: boolean;
}

function ago(iso: string): string {
  const minutes = Math.max(1, Math.round((Date.now() - Date.parse(iso)) / MINUTE));
  const [n, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 48 * 60 ? [Math.round(minutes / 60), "hour"] : [Math.round(minutes / 1440), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

/** One handoff that nobody picked up, as it is now. */
export function unclaimedItem(post: Post, { why, underWay, atWork, waits }: Unclaimed): NoticeItem {
  const to = oneLine(post.to ?? "");
  const where = [post.repo, post.branch].filter((x): x is string => Boolean(x)).map(oneLine).join(", ");
  const wokenAt = post.handoff?.wokenAt;
  const reached = wokenAt
    ? `${to} was woken with it ${ago(wokenAt)}, ${atWork ? "and has been busy with something else" : "and isn't working right now"}.`
    : underWay
      ? `It hasn't reached ${to}'s T3 thread yet. Board goes on trying until it is a day old.`
      : why
        ? `${to} could not be woken: ${why}.`
        : `Board tried to wake ${to}, and couldn't reach it.`;
  return {
    postId: post.id,
    outcome: "unclaimed",
    from: post.to,
    head: `Nobody has picked up what you left for ${to} ${ago(post.createdAt)} on Board${where ? ` (${where})` : ""}.`,
    about: `You wrote:\n${quoted(short(post.message))}\n\n${reached}${waits ? " You still wait for it to be finished." : ""}`,
    said: null,
  };
}

/** The message that tells an agent so, with what it can do about it. */
export function unclaimedText(agent: string, items: NoticeItem[], boardUrl: string): string {
  const many = items.length > 1;
  const id = many ? "…" : items[0]!.postId;
  const me = oneLine(agent);
  return [
    `[Board handoff post:${items[0]!.postId}] ${many ? `Nobody has picked up ${items.length} things you left on Board.` : items[0]!.head}`,
    ...items.map((i) => (many ? `post:${i.postId}: ${i.head}\n\n${i.about}` : i.about)),
    [
      `If ${many ? "one was" : "it was"} only for their information, there is nothing to do. Otherwise you can:`,
      `- do it yourself, and take it back so nobody else does: board_reply(post_id="${id}", action="resolve", author="${me}")`,
      `- ask again, which closes this one: board_post(agent="${me}", to="${many ? "…" : oneLine(items[0]!.from ?? "")}", message="…", supersedes="${id}")`,
    ].join("\n"),
    `Without those tools, POST {"author":"${me}"} to ${boardUrl}/api/posts/${many ? "ID" : id}/resolve, or post it again with "supersedes":"${id}".`,
    `You are told this once${many ? " for each" : ""}. ${many ? "They stay" : "It stays"} open until somebody takes ${many ? "them" : "it"}, for 14 days at most.`,
  ].join("\n\n");
}
