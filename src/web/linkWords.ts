import { gitHubLink } from "../shared/github";
import { isLoopback, isPublicHost } from "../shared/addresses";
import type { LinkPreview, LinkState } from "../shared/previews";
import type { Post } from "../shared/types";
import { visible } from "../shared/visible";

export interface LinkWords {
  kind: "pull" | "issue" | "commit" | "release" | "github" | "web" | "private";
  /** Where it leads, going by its address and never by what the page says. This comes first. */
  place: string;
  /** What follows that in the address, as long as nothing better is known. */
  path: string;
  /** What the page or the pull request calls itself. */
  title: string | null;
  state: LinkState | null;
  /** What and where it is, where there is a line for it. Also from the address alone. */
  about: string;
}

/** As much of it as could ever show. */
const short = (text: string) => visible(text).slice(0, 200);

function readable(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** The end that all names on the board's own tailnet have, when it is on one. */
const ownEnd = (boardUrl = "") => (URL.canParse(boardUrl) && /^[^.]+(\.[^.]+\.ts\.net)$/.exec(new URL(boardUrl).hostname)?.[1]) || null;

/** What to say about a link in an update on this project, from this computer: what the board found out, and what its address says. */
export function linkWords(link: string, { host, repo }: Pick<Post, "host" | "repo">, boardUrl?: string, found?: LinkPreview): LinkWords {
  const { title = null, state = null, own = false } = found ?? {};
  const hub = gitHubLink(link);
  if (hub) {
    const from = `${hub.owner}/${hub.repo}`;
    // Anybody can have a repo called the same as yours, so only yours goes without its owner, and in its own project without its name
    const whose = !own ? from : hub.repo.toLowerCase() === repo?.toLowerCase() ? "" : hub.repo;
    const name = short(hub.name);
    const which = hub.kind === "commit" ? ` ${hub.id.slice(0, 7)}` : hub.kind === "release" ? ` ${hub.id}` : `#${hub.id}`;
    return {
      kind: hub.kind === "other" ? "github" : hub.kind,
      place: title ? (whose + which).trim() : from,
      path: title || name === hub.repo ? "" : name,
      title,
      state,
      // Whose it is comes first here too. A tag can be called anything, also "v2 in" and somebody else's repo
      about: title ? `${from}: ${name}${state ? `, ${state}` : ""}` : `${from} on GitHub`,
    };
  }
  const url = new URL(link);
  const name = url.hostname.replace(/^\[|\]$|\.$/g, "").toLowerCase();
  const end = ownEnd(boardUrl);
  // A tailnet can put a page on the internet, so one on another tailnet is as far away as any other
  if (!isPublicHost(url.hostname) && (!name.endsWith(".ts.net") || (end && name.endsWith(end)))) {
    const here = name === "localhost" || name.endsWith(".localhost") || isLoopback(name);
    const computer = here ? host : end && name.endsWith(end) ? name.slice(0, -end.length) : name;
    return { kind: "private", place: `Page on ${computer}`, path: "", title: null, state: null, about: here ? `Only opens on ${host}` : "On your own network" };
  }
  const site = name.replace(/^www\./, "");
  return { kind: "web", place: site, path: title ? "" : short(readable(url.pathname)).replace(/\/$/, ""), title, state: null, about: site };
}
