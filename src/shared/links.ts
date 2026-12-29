import { PULL_REQUEST } from "./always";
import type { Post, PostLink } from "./types";

export const LINK_LIMITS = { links: 10, name: 100, url: 2000 };

export type LinkKind = "web" | "pull" | "post" | "thread";

/** Where a link goes is all its address says, so nothing has to be stored about it. */
export function linkKind(url: string): LinkKind {
  if (url.startsWith("post:")) return "post";
  if (url.startsWith("t3-thread:")) return "thread";
  return PULL_REQUEST.test(url) ? "pull" : "web";
}

/** An http(s) link, or null. */
export function webUrl(raw: string | null | undefined): string | null {
  const text = raw?.trim();
  if (!text || !URL.canParse(text)) return null;
  const url = new URL(text);
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
}

export const threadAddress = (environment: string, thread: string) => `t3-thread://v2/${environment}/${thread}`;
const THREAD = /^(?:t3-thread:\/\/v2|t3code:\/\/threads|https:\/\/app\.t3\.codes\/threads)\/([^/?#\s]+)\/([^/?#\s]+)\/?(?:[?#]\S*)?$/;

/** The one way each address is kept, or null when it is no kind the board opens. */
export function readAddress(raw: string): string | null {
  const text = raw.trim().replace(/^\[(.*)\]$/, "$1");
  const post = /^(?:post:)?(post_\w+)$/.exec(text);
  if (post) return `post:${post[1]}`;
  const thread = THREAD.exec(text);
  return thread ? threadAddress(thread[1]!, thread[2]!) : webUrl(text);
}

export const linkedPost = (url: string): string | null => (linkKind(url) === "post" ? url.slice("post:".length) : null);

export function linkedThread(url: string): string | null {
  if (linkKind(url) !== "thread") return null;
  try {
    return decodeURIComponent(url.split("/").at(-1)!);
  } catch {
    return null;
  }
}

const siteOf = (url: string) => new URL(url).hostname.replace(/^www\./, "");

/** What to call a link nobody named. */
function plainName(url: string): string {
  switch (linkKind(url)) {
    case "post":
      return "Board post";
    case "thread":
      return "T3 thread";
    case "pull":
      return `Pull request ${/\/pull\/(\d+)/.exec(url)![1]}`;
    case "web":
      return siteOf(url);
  }
}

export const linkName = ({ url, name, title }: PostLink): string => name || title || plainName(url);

/** Where a link leads, for beside its name, or null when the name says so already. */
export function linkPlace(link: PostLink): string | null {
  const name = linkName(link);
  switch (linkKind(link.url)) {
    case "post":
      return name === plainName(link.url) ? null : "Board";
    case "thread":
      return name === plainName(link.url) ? null : "T3";
    case "pull":
      return link.url.split("/")[4]!;
    case "web":
      return name === siteOf(link.url) ? null : siteOf(link.url);
  }
}

/** What to call a task that is only this link: the words in a page's address, when it has some. */
export function linkTitle(link: PostLink): string {
  if (link.name || link.title || linkKind(link.url) !== "web") return linkName(link);
  const last = new URL(link.url).pathname.split("/").filter(Boolean).at(-1) ?? "";
  const words = last.replace(/\.\w{2,5}$/, "").split(/[-_]+/).filter(Boolean);
  if (words.length < 2 || !words.every((w) => /^(?:[a-z]{1,20}|\d{1,4})$/i.test(w))) return linkName(link);
  const text = words.join(" ");
  return `${text[0]!.toUpperCase()}${text.slice(1)}`;
}

/** Everything a post links to. Its button's link comes first, unless it is in the list with a name of its own. */
export function linksOf({ links = [], actionUrl }: Pick<Post, "links" | "actionUrl">): PostLink[] {
  return !actionUrl || links.some((l) => l.url === actionUrl) ? links : [{ url: actionUrl, name: null }, ...links];
}

const ADDRESS = /\[([^\]\n]+)\]\(([a-z\d-]+:[^\s)]+)\)|(?:(?:https?|t3-thread|t3code):\/\/[^\s<>"'`]+|\bpost:post_\w+)/gi;
/** Punctuation after an address belongs to the sentence, and ")" only when unbalanced. */
const withoutEnd = (url: string) => {
  const cut = url.replace(/[.,;:!?*]+$/, "");
  return cut.endsWith(")") && cut.split(")").length > cut.split("(").length ? cut.slice(0, -1) : cut;
};
/** Words that need what comes after them. */
const LEADS_ON = /\b(?:at|on|in|from|to|via|with|about|into|after|before|is|of|for|by|and|or|see|the|this|visit|open|read|use)$/i;

const saysSomething = (text: string) => /[^\s\p{P}]/u.test(text);

/** What the human typed or pasted, as a title and the links that were in it. No title means there were only links. */
export function readTask(text: string): { title: string | null; links: PostLink[] } {
  const links: PostLink[] = [];
  let title = "";
  let at = 0;
  for (const m of text.matchAll(ADDRESS)) {
    const found = m[2] ?? withoutEnd(m[0]);
    const url = readAddress(found);
    if (!url || url.length > LINK_LIMITS.url) continue;
    const same = links.find((l) => l.url === url);
    if (!same && links.length === LINK_LIMITS.links) continue;
    const link = same ?? { url, name: m[1]?.trim().slice(0, LINK_LIMITS.name) || null };
    const end = m.index + (m[2] ? m[0].length : found.length);
    title += text.slice(at, m.index);
    // In the middle of a sentence it is a word, and before or after one it isn't
    const isLast = !saysSomething(text.slice(end).replace(ADDRESS, ""));
    if (link.name || (isLast ? LEADS_ON.test(title.trim()) : saysSomething(title))) title += linkName(link);
    if (!same) links.push(link);
    at = end;
  }
  if (links.length === 0) return { title: text.trim() || null, links };
  title = `${title}${text.slice(at)}`.replace(/\(\s*\)/g, "").trim().replace(/[ \t]+/g, " ").replace(/\s*[:;,–—-][\s.]*$/, "").replace(/\s+([.!?]+)$/, "$1").replace(/^[:;,.–—-]+\s*/, "");
  return { title: saysSomething(title) ? title : null, links };
}

/** Raw addresses in a line of text, cut down to the site they lead to. */
export const shortAddresses = (text: string) =>
  text.replace(/https?:\/\/[^\s<>"'`]+/gi, (found) => {
    const url = withoutEnd(found);
    return `${webUrl(url) ? siteOf(url) : url}${found.slice(url.length)}`;
  });

/** An address the human typed, with or without its https. */
export function typedLink(text: string): string | null {
  const address = readAddress(text);
  if (address) return address.length <= LINK_LIMITS.url ? address : null;
  return /^[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$/i.test(text.trim()) ? webUrl(`https://${text.trim()}`) : null;
}
