import { postTarget, type PostTarget } from "../shared/answer";
import { linkTitle, readTask } from "../shared/links";
import { isOwnTask, isTask, NOT_DONE, wasDone } from "../shared/tasks";
import type { BoardState, Post, Reply } from "../shared/types";
import type { Outgoing } from "./drafts";

/** What you did to a task goes under one of these, with its ID after it. */
export const checkId = (postId: string) => `task:${postId}`;
export const editId = (postId: string) => `edit:${postId}`;
export const addId = (key: string) => `add:post_${key}`;
export const isTaskAction = (id: string): boolean => /^(task|edit|add):/.test(id);

type Acting = ReadonlyMap<string, { at: number; answer?: Outgoing }>;

/** One you just wrote down, the way Board will have it. */
function added({ key, text, at, to }: Outgoing, newest: string): Post {
  const typed = readTask(text);
  const { title } = typed;
  const links = [...typed.links, ...((to.kind === "task" && to.change === "add" && to.links) || [])];
  // By this device's clock, which can be behind Board's
  const created = new Date(at).toISOString();
  return {
    id: `post_${key}`,
    createdAt: created > newest ? created : newest,
    agent: "you", source: "human", host: "", repo: null, branch: null, topic: null, to: null,
    state: "todo",
    message: title ?? linkTitle(links[0]!),
    details: null, threadId: null, choices: [], multiSelect: false, recommended: null,
    resolvedAt: null, pickup: null, nudgedAt: null, images: [], actionUrl: null, links, touches: [],
    expiresAt: null, resolvedBy: null, handoff: null, replies: [],
  };
}

/** A task with what you did to it a moment ago, which Board may not know of yet. Null when you deleted it. */
function now(p: Post, acting: Acting): Post | null {
  const edit = acting.get(editId(p.id))?.answer;
  if (edit?.to.kind === "task" && edit.to.change === "edit") {
    const { instructions, links } = edit.to;
    const titles = new Map(p.links?.map((l) => [l.url, l.title]));
    p = {
      ...p,
      message: edit.text,
      details: instructions || null,
      actionUrl: null,
      links: links.map((l) => ({ ...l, title: l.title ?? titles.get(l.url) })),
    };
  }
  const { at, answer } = acting.get(checkId(p.id)) ?? {};
  if (!answer) return p;
  const { key, to, text } = answer;
  if (to.kind === "task" && to.change === "delete") return null;
  const putBack = to.kind === "task";
  const when = new Date(at!).toISOString();
  const said: Reply = { id: `rep_${key}`, postId: p.id, createdAt: when, author: "you", source: "human", message: putBack ? NOT_DONE : text };
  return {
    ...p,
    replies: p.replies.some((r) => r.id === said.id) ? p.replies : [...p.replies, said],
    ...(putBack ? { resolvedAt: null, resolvedBy: null } : { resolvedAt: p.resolvedAt ?? when }),
  };
}

/** Where it goes when you check one off or hand it back. */
export function checkTarget(p: Post, acting: Acting, onItsWay: string[]): PostTarget {
  const target = postTarget(p, true, onItsWay);
  const last = acting.get(checkId(p.id))?.answer?.to;
  // One you put back a moment ago may still be closed on Board, and this may go there instead of that
  if (last?.kind === "task" && last.change === "reopen") target.seen.open = false;
  return target;
}

/**
 * The tasks to do and those done, the newest of each first. Board keeps only the last of those done in
 * its state; `found` has any others that a search turned up.
 */
export function taskList(
  state: Pick<BoardState, "todos" | "doneTasks">,
  acting: Acting,
  found: Post[] = []
): { open: Post[]; done: Post[] } {
  const known = [...(state.todos ?? []), ...(state.doneTasks ?? []), ...found.filter((p) => !p.resolvedAt || wasDone(p))].filter(isTask);
  // Board's own copy is the latest
  const board = [...new Map(known.toReversed().map((p) => [p.id, p])).values()].toReversed();
  const ids = new Set(board.map((p) => p.id));
  const newest = board.reduce((last, p) => (p.createdAt > last ? p.createdAt : last), "");
  const adds = [...acting.values()].flatMap(({ answer }) =>
    answer?.to.kind === "task" && answer.to.change === "add" && !ids.has(`post_${answer.key}`) ? added(answer, newest) : []
  );
  const all = [...adds.toReversed(), ...board].flatMap((p) => now(p, acting) ?? []);
  return {
    open: all.filter((p) => !p.resolvedAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    done: all.filter((p) => p.resolvedAt).sort((a, b) => b.resolvedAt!.localeCompare(a.resolvedAt!)),
  };
}

/** When the last task from an agent was added, or "". */
export const lastFromAgents = (open: Post[]): string =>
  open.reduce((last, p) => (!isOwnTask(p) && p.createdAt > last ? p.createdAt : last), "");

/** How many agents have added since you last looked. */
export const newTasks = (open: Post[], seen: string): number => open.filter((p) => !isOwnTask(p) && p.createdAt > seen).length;
