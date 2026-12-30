import { ticks } from "../shared/choices";
import type { Post } from "../shared/types";
import { oneLine } from "../shared/words";

/**
 * What the human left out when they last picked from several, as a line for an agent, or nothing. It stays
 * with that answer however much is written after it, until they pick again. An answer in words of their own
 * says it itself, and one that Board can't tell is theirs picks nothing for them.
 */
export function notPicked({ choices, multiSelect, dismissed, replies }: Pick<Post, "choices" | "multiSelect" | "dismissed" | "replies">): string[] {
  if (!multiSelect || dismissed) return [];
  const last = replies.findLast((r) => (r.source === "human" || r.source === "cli") && !r.unknownDevice && ticks(choices, r.message).length > 0);
  const [picked, other] = last ? ticks(choices, last.message) : [];
  // Two ways to read it, and nobody knows which one they meant
  if (!picked || other) return [];
  const no = choices.filter((c) => !picked.includes(c));
  if (no.length === 0) return [];
  const list = (some: string[]) => some.map((c) => `"${oneLine(c)}"`).join(", ");
  if (last === replies.at(-1)) return [`Not picked, so a no for now: ${list(no)}.`];
  return [`The human picked ${list(picked)} earlier. Not picked, so a no for now unless the human has said otherwise since: ${list(no)}.`];
}
