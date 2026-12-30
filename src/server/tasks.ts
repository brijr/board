/** What agents may do with the human's task list: add to it, and see, finish or take back their own. */
import { linksOf } from "../shared/links";
import { isHumansName } from "../shared/reserved-names";
import { DONE, isOwnTask, isTask } from "../shared/tasks";
import type { CreatePostInput, Post, PostLink, PostSource } from "../shared/types";
import { named } from "../shared/words";
import type { Who } from "./access";
import { taskStatus, type BoardHub } from "./hub";
import type { ScopeContext } from "./scope";

/** How long an agent still sees a task of its own once it is closed. */
const CLOSED_HOURS = 48;

/** Who asks, by the name it gives and the key it came in with, if it needed one. */
export interface TaskAgent {
  agent: string;
  who?: Who;
  scope?: ScopeContext;
}

/** A task the way its agent is shown it. */
export interface TaskItem {
  id: string;
  title: string;
  instructions: string | null;
  links: Array<Pick<PostLink, "url" | "name">>;
  /** `done` is also what the agent finished itself. `closed` is anything else, and `meaning` says what. */
  status: "open" | "done" | "closed";
  addedAt: string;
  closedAt: string | null;
  repo: string | null;
  replies: Array<{ author: string; source: PostSource; message: string; at: string }>;
  /** What the human's last word on it means. */
  meaning?: string;
}

export function taskItem(post: Post): TaskItem {
  const done = post.resolvedAt !== null && post.replies.at(-1)?.message === DONE;
  return {
    id: post.id,
    title: post.message,
    instructions: post.details,
    links: linksOf(post),
    status: !post.resolvedAt ? "open" : done ? "done" : "closed",
    addedAt: post.createdAt,
    closedAt: post.resolvedAt,
    repo: post.repo,
    replies: post.replies.map((r) => ({ author: r.author, source: r.source, message: r.message, at: r.createdAt })),
    meaning: taskStatus(post)[0],
  };
}

/** Only the board itself can add to the human's own list. */
export const NOT_YOURS_TO_ADD =
  "Only the human can add a task as themselves, on the board itself. Use your own agent name: it goes on their list with that.";

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** A name is all most agents have. One with a key can't pass for another by using its name. */
const isTheirs = (hub: BoardHub, post: Post, { agent, who }: TaskAgent) =>
  same(post.agent, agent) && (who?.kind !== "agent" || hub.db.keyOf(post.id) === who.id);

/** Why an agent can't close this post, when it is a task somebody else left or it uses the human's name, or null. */
export function whyNotClose(hub: BoardHub, post: Post, agent: string | null | undefined, who?: Who): string | null {
  if (hub.watch.refuses && agent && isHumansName(agent)) return "Only the human closes things under that name. Use your own agent name.";
  if (!isTask(post)) return null;
  if (!agent) return "Only the agent that left a task can close it, so say who you are: send your agent name as `author`.";
  return isTheirs(hub, post, { agent, who }) ? null : `This is ${named(post.agent)}'s task. Only they and the human can close it.`;
}

/** Why an agent's new post can't take the place of the one it names, which would close that, or null. */
export function whyNotReplace(hub: BoardHub, { supersedes, agent }: Pick<CreatePostInput, "supersedes" | "agent">, who?: Who): string | null {
  const old = supersedes ? hub.db.getPost(supersedes.trim()) : null;
  return old && whyNotClose(hub, old, agent, who);
}

/** An agent's own tasks, the newest first. */
export const tasksOf = (hub: BoardHub, { agent, who, scope }: TaskAgent, repo?: string): Post[] =>
  hub.db.listTasksOf(agent, {
    since: new Date(Date.now() - CLOSED_HOURS * 3_600_000).toISOString(),
    repo,
    policy: scope?.policy,
    keyId: who?.kind === "agent" ? who.id : undefined,
  });

/** The same thing asked again, by an agent that forgot or never heard that it got here. */
export const alreadyThere = (hub: BoardHub, by: TaskAgent, title: string, repo?: string): Post | undefined =>
  tasksOf(hub, by, repo).find((p) => !p.resolvedAt && p.message === title);

/** One of the agent's own tasks, or why it can't have it. */
export function ownTask(hub: BoardHub, by: TaskAgent, id: string): { post: Post } | { error: string; status: 403 | 404 } {
  const post = hub.db.getPost(id);
  if (!post || !isTask(post) || isOwnTask(post) || (by.scope && !by.scope.policy.allowsPost(post))) {
    return { error: `No task ${id}.`, status: 404 };
  }
  const why = whyNotClose(hub, post, by.agent, by.who);
  return why ? { error: why, status: 403 } : { post };
}

/** Its agent did it after all, or no longer needs it. One the human closed first stays as they left it. */
export function closeTask(hub: BoardHub, post: Post, how: "done" | "withdraw", { agent, scope }: TaskAgent, source: PostSource): Post {
  if (post.resolvedAt) return post;
  if (how === "withdraw") return hub.resolvePost(post.id, agent) ?? post;
  return hub.createReply({ postId: post.id, message: DONE, author: agent, source, resolve: true }, false, undefined, scope)?.post ?? post;
}
