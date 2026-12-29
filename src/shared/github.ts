/** What a GitHub address points to, read from the address itself. */
export interface GitHubLink {
  owner: string;
  repo: string;
  kind: "pull" | "issue" | "commit" | "release" | "other";
  /** The number, the commit or the tag that `kind` is about. */
  id: string;
  /** What to call it when nobody could be asked for its title. */
  name: string;
}

/** Nothing else can be in them, so they can go into a question to GitHub as they are. */
const NAME = /^[\w.-]{1,100}$/;
/** What git lets a tag be called, and not longer than anybody would. */
const TAG = /^[^\s\p{C}~^:?*[\\]{1,200}$/u;

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

export function gitHubLink(url: string): GitHubLink | null {
  if (!URL.canParse(url)) return null;
  const { protocol, host, pathname } = new URL(url);
  if (protocol !== "https:" || !/^(?:www\.)?github\.com$/.test(host)) return null;
  const [owner = "", repo = "", what = "", id = "", ...rest] = pathname.split("/").filter(Boolean).map(decoded);
  if (!NAME.test(owner) || !NAME.test(repo)) return null;
  const link = (kind: GitHubLink["kind"], name: string, about = id): GitHubLink => ({ owner, repo, kind, id: about, name });
  const isNumber = /^\d{1,9}$/.test(id);
  if (what === "pull" && isNumber) return link("pull", `Pull request ${id}`);
  if (what === "issues" && isNumber) return link("issue", `Issue ${id}`);
  if (what === "commit" && /^[0-9a-f]{7,40}$/.test(id)) return link("commit", `Commit ${id.slice(0, 7)}`);
  const tag = rest.join("/");
  if (what === "releases" && id === "tag" && TAG.test(tag)) return link("release", `Release ${tag}`, tag);
  const others: Record<string, string> = {
    releases: "Releases",
    pulls: "Pull requests",
    issues: "Issues",
    commits: "Commits",
    compare: "Changes",
    actions: id === "runs" ? "Check run" : "Checks",
    discussions: isNumber ? `Discussion ${id}` : "Discussions",
    tree: rest.at(-1) ?? id,
    blob: rest.at(-1) ?? "File",
  };
  return link("other", (Object.hasOwn(others, what) && others[what]) || repo);
}
