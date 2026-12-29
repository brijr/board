import { linkedPost, linkTitle, readTask } from "../shared/links";
import { firstWords, plainText } from "../shared/plain";
import { isOwnTask } from "../shared/tasks";
import type { Post } from "../shared/types";
import { newSendKey } from "./api";
import type { Outgoing } from "./drafts";
import type { Send } from "./hooks";
import { say } from "./notices";
import { addId, checkId } from "./taskList";

/** Enough to say something, so "Done. The new page is up" doesn't become "Done". */
const SENTENCE = /^.{12,}?[.!?](?=\s)/;

/** What a post is called on your own list: its first sentence, as far as that fits, without addresses. */
export function savedTitle({ message, agent }: Pick<Post, "message" | "agent">): string {
  const line = message.split("\n").map(plainText).find(Boolean) ?? "";
  const { title, links } = readTask(line);
  const words = title ?? (links[0] ? linkTitle(links[0]) : `Post from ${agent}`);
  return firstWords((SENTENCE.exec(words)?.[0] ?? words).replace(/(?<!\.)\.$/, ""));
}

/**
 * Which posts are on your list, and as which task. One you checked off isn't on it any more, so saving
 * its post again puts it back on top as a new one.
 */
export function savedAs(open: Post[]): ReadonlyMap<string, Post> {
  const saved = new Map<string, Post>();
  for (const task of open) {
    if (!isOwnTask(task)) continue;
    for (const { url } of task.links ?? []) {
      const id = linkedPost(url);
      if (id && !saved.has(id)) saved.set(id, task);
    }
  }
  return saved;
}

interface Acts {
  acting: ReadonlyMap<string, { answer?: Outgoing }>;
  send: Send;
  takeBack: (id: string) => boolean;
}

/**
 * Puts a post on your list, or takes it off when it is there. It shows at once, and the header says so.
 * `task` is the one it is on your list as, and `todos` is what Board has there.
 */
export function toggleSaved(post: Post, task: Post | undefined, todos: Post[], { acting, send, takeBack }: Acts): void {
  if (task) {
    // Board may not have heard of it yet
    if (takeBack(addId(task.id.slice("post_".length)))) return say("Taken off Tasks");
    // You may have written on the task since, so there is a moment to undo this
    return send({
      id: checkId(task.id),
      to: { kind: "task", change: "delete", postId: task.id },
      text: "",
      label: "Taken off Tasks",
      about: plainText(task.message),
    });
  }
  const goingAway = todos.filter(({ id }) => {
    const to = acting.get(checkId(id))?.answer?.to;
    return to?.kind === "task" && to.change === "delete";
  });
  const was = savedAs(goingAway).get(post.id);
  if (!was || !takeBack(checkId(was.id))) {
    const key = newSendKey();
    const title = firstWords(plainText(post.message));
    send({
      id: addId(key),
      key,
      to: { kind: "task", change: "add", links: [{ url: `post:${post.id}`, name: null, title }] },
      text: savedTitle(post),
      label: "Saved to Tasks",
      about: "",
      atOnce: true,
    });
  }
  say("Saved to Tasks");
}
