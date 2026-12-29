import type { Post } from "./types";

/** What the feed can be narrowed to. */
export const POST_KINDS = ["done", "answered", "progress", "notes"] as const;
export type PostKind = (typeof POST_KINDS)[number];

/** What a post is in the feed. Null for a question that is still open, which has a card, and for a task, which has its own list. */
export function kindOf({ state, resolvedAt, deferred }: Pick<Post, "state" | "resolvedAt" | "deferred">): PostKind | null {
  if (state === "todo" && !deferred) return null;
  if (state === "done") return "done";
  if (state === "working") return "progress";
  if (state === "note") return "notes";
  return resolvedAt ? "answered" : null;
}
