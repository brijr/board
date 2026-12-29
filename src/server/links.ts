/** The links that go with a task: which ones are taken, and what those to a post or thread are called. */
import { LINK_LIMITS, linkedPost, linkedThread, readAddress, threadAddress } from "../shared/links";
import { plainText } from "../shared/plain";
import { isOwnTask } from "../shared/tasks";
import type { Post, PostLink, T3Thread } from "../shared/types";
import type { BoardDb, StoredT3Node } from "./db";
import type { ScopePolicy } from "./scope";

/** How a link is sent. Only an address will do too. */
export type SentLink = string | { url?: unknown; name?: unknown };

/** Whose links they are decides what they can point to. */
export interface LinkOwner {
  policy?: ScopePolicy;
  /** The human can link to what is on their own list, which no agent knows of. */
  isHuman?: boolean;
}

const KINDS = "Give an http(s) address, a post on this board (post:post_abc123) or a T3 thread (thread:ID).";
const TITLE = 80;

const nodesFor = (db: BoardDb, policy?: ScopePolicy): StoredT3Node[] =>
  db.listT3Nodes().filter((n) => !policy || policy.allowsNode(n));

function postFor(db: BoardDb, id: string, { policy, isHuman }: LinkOwner): Post | null {
  const post = db.getPost(id);
  return post && (!policy || policy.allowsPost(post)) && (isHuman || !isOwnTask(post)) ? post : null;
}

/** The environment and thread in the address T3 gave for it, however that address looks. */
function addressOf({ id, t3Url }: Pick<T3Thread, "id" | "t3Url">): string | null {
  if (!t3Url || !URL.canParse(t3Url)) return null;
  const environment = new URL(t3Url).pathname.split("/").filter(Boolean).at(-2);
  return environment ? threadAddress(environment, encodeURIComponent(id)) : null;
}

/** Links as they are kept, or what is wrong with them, said so an agent can put it right. */
export function readLinks(db: BoardDb, sent: unknown, owner: LinkOwner): { links: PostLink[] } | { error: string } {
  const list = Array.isArray(sent) ? (sent as SentLink[]) : [];
  if (list.length > LINK_LIMITS.links) {
    return { error: `\`links\` has ${list.length}, and a task can have ${LINK_LIMITS.links} at most. Put the ones they need first.` };
  }
  const links: PostLink[] = [];
  for (const [i, item] of list.entries()) {
    const { url: raw, name } = typeof item === "string" ? { url: item, name: null } : item;
    const bad = (why: string) => ({ error: `\`links[${i}]\`: ${why}` });
    if (typeof raw !== "string" || !raw.trim()) return bad("`url` is required.");
    if (raw.length > LINK_LIMITS.url) return bad(`the address is ${raw.length} characters, and ${LINK_LIMITS.url} is the most.`);
    if (name !== undefined && name !== null && typeof name !== "string") return bad("`name` must be a string.");
    if (name && name.trim().length > LINK_LIMITS.name) {
      return bad(`\`name\` is ${name.trim().length} characters, and ${LINK_LIMITS.name} is the most. Say what it is in a few words.`);
    }
    const read = resolve(db, raw.trim(), owner);
    if ("error" in read) return bad(read.error);
    if (links.some((l) => l.url === read.url)) continue;
    links.push({ url: read.url, name: name?.replace(/\s+/g, " ").trim() || null });
  }
  return { links };
}

function resolve(db: BoardDb, raw: string, owner: LinkOwner): { url: string } | { error: string } {
  const threads = () => nodesFor(db, owner.policy).flatMap((n) => n.payload.threads);
  // A delegate's real ID starts with "thread:" too
  const id = /^\[?(thread:[^\]\s]+)\]?$/.exec(raw)?.[1];
  if (id) {
    const found = threads().find((t) => t.id === id) ?? threads().find((t) => t.id === id.slice("thread:".length));
    const url = found && addressOf(found);
    return url ? { url } : { error: `no T3 thread \`${id.slice("thread:".length)}\` on this board. Send its address instead (t3-thread://…), or leave it out.` };
  }
  const url = readAddress(raw);
  if (!url) return { error: `\`${raw.slice(0, 80)}\` isn't a link the board can open. ${KINDS}` };
  const postId = linkedPost(url);
  if (postId) return postFor(db, postId, owner) ? { url } : { error: `no post \`${postId}\` on this board.` };
  if (url.startsWith("http")) {
    // Copied from the board or from T3 in a browser, it is still that post or that thread
    const item = /^post:(post_\w+)$/.exec(new URL(url).searchParams.get("item") ?? "")?.[1];
    if (item && postFor(db, item, owner)) return { url: `post:${item}` };
    const page = url.replace(/[?#].*$/, "").replace(/\/$/, "");
    const thread = threads().find((t) => t.t3Url?.replace(/[?#].*$/, "").replace(/\/$/, "") === page);
    const address = thread && addressOf(thread);
    if (address) return { url: address };
  }
  return { url };
}

/** Adds what linked posts and threads are called, for as far as whoever looks may see them. */
export function linkTitles(db: BoardDb, policy?: ScopePolicy): <T extends Pick<Post, "state" | "agent" | "links">>(post: T) => T {
  let threads: Map<string, string> | null = null;
  const posts = new Map<string, Post | null>();
  const titleOf = (url: string, isHuman: boolean): string | undefined => {
    const postId = linkedPost(url);
    if (postId) {
      if (!posts.has(postId)) posts.set(postId, postFor(db, postId, { policy, isHuman: true }));
      const post = posts.get(postId);
      return post && (isHuman || !isOwnTask(post)) ? firstWords(plainText(post.message)) : undefined;
    }
    const threadId = linkedThread(url);
    if (!threadId) return undefined;
    threads ??= new Map(nodesFor(db, policy).flatMap((n) => n.payload.threads.map((t) => [t.id, t.title] as const)));
    return threads.get(threadId);
  };
  return (post) => {
    if (!post.links) return post;
    const isHuman = isOwnTask(post);
    return {
      ...post,
      links: post.links.map((link) => {
        const title = titleOf(link.url, isHuman);
        return title ? { ...link, title } : link;
      }),
    };
  };
}

function firstWords(text: string): string {
  if (text.length <= TITLE) return text;
  const cut = text.slice(0, TITLE);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), TITLE / 2)).replace(/[\s,;:.–—-]+$/, "")}…`;
}
