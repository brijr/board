import type { NeedsYouItem, Post, PostLink, SeenCard, SeenPost } from "./types";

export interface PostTarget {
  kind: "post";
  postId: string;
  resolve: boolean;
  seen: SeenPost;
}

/** A change to your tasks. Checking one off is a reply on it instead. */
export type TaskTarget = { kind: "task" } & (
  /** Its text is what you typed, addresses and all. One that came from a post links to it. */
  | { change: "add"; links?: PostLink[] }
  /** Its text is the title. All of it is sent, so the last one there is what stays. */
  | { change: "edit"; postId: string; instructions: string; links: PostLink[] }
  | { change: "reopen"; postId: string }
  | { change: "delete"; postId: string }
);

/** A question you closed without answering it. Its agent is told that, and that it is no yes. */
export interface DismissTarget {
  kind: "dismiss";
  postId: string;
  seen: SeenPost;
}

/**
 * Where an answer goes, and what you had in front of you when you gave it. Kept with one that is on
 * its way, so it can go out after a reload.
 */
export type AnswerTarget =
  | PostTarget
  | { kind: "t3-question"; host: string; runId: string; waitName: string; seen: SeenCard | undefined }
  | { kind: "t3-request"; host: string; threadId: string; seen: SeenCard | undefined }
  | DismissTarget
  | TaskTarget;

/** `onItsWay` has the keys of what you wrote on it that Board doesn't show yet. */
export function postTarget(
  { id, replies, resolvedAt }: Pick<Post, "id" | "replies" | "resolvedAt">,
  resolve: boolean,
  onItsWay: string[] = []
): PostTarget {
  const yours = replies.filter((r) => r.source === "human" || r.source === "cli").map((r) => r.id);
  return {
    kind: "post",
    postId: id,
    resolve,
    seen: { replies: [...yours, ...onItsWay.map((key) => `rep_${key}`)], open: resolvedAt === null },
  };
}

export function answerTarget(item: NeedsYouItem): AnswerTarget {
  if (item.kind === "post") return postTarget({ id: item.postId, replies: item.replies, resolvedAt: null }, true);
  if (item.kind === "t3-question") {
    return { kind: "t3-question", host: item.host, runId: item.runId, waitName: item.waitName, seen: item.seen };
  }
  return { kind: "t3-request", host: item.host, threadId: item.threadId, seen: item.seen };
}
