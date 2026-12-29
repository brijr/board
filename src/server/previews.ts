import { homedir } from "node:os";
import { gitHubLink, type GitHubLink } from "../shared/github";
import { isPublic } from "../shared/addresses";
import { hasPreview, mayOpen, mayOpenPicture, type LinkState } from "../shared/previews";
import type { Post } from "../shared/types";
import { visible } from "../shared/visible";
import type { BoardDb, PreviewFound } from "./db";
import { hasTooManyPasses, sniffImage, type ImageInfo } from "./images";
import { addressesOf, fetchAt, hostOf, isNearby } from "./outside";
import { shrink } from "./shrink";

/** What a page says about itself, as text. */
export interface PageWords {
  title: string | null;
  /** Where its picture is. */
  picture: string | null;
}

/** Runs `gh` with these arguments and gives what it printed, or null when there is no `gh`. */
export type RunGh = (args: string[]) => Promise<string | null>;
/** One request, to an address that was looked at. */
export type GetFrom = (url: string, addresses: string[], init: RequestInit) => Promise<Response>;

export interface PreviewOptions {
  gh?: RunGh;
  get?: GetFrom;
  /** Where a URL leads. */
  addresses?: (url: string) => Promise<string[]>;
  /** The networks this computer is in, where nothing is called. */
  networks?: () => string[];
  /** How often pull requests that are still open are looked at again. */
  refreshMs?: number;
  /** How long a page gets to answer, and its picture as long again. */
  waitMs?: number;
}

const WAIT_MS = 8_000;
const MAX_REDIRECTS = 3;
const MAX_PAGE_BYTES = 512 * 1024;
const MAX_PICTURE_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
/** Sharp at the size of an icon, whichever part of it shows. */
const PICTURE_WIDTH = 360;
/** Pages waiting their turn, and opened in an hour. More than that is no longer people working. */
const MAX_WAITING = 10;
const MAX_AN_HOUR = 20;
const HOUR_MS = 3_600_000;
const REFRESH_MS = 5 * 60_000;
/** A pull request nobody wrote about for so long is left as it was. */
const STILL_ABOUT_MS = 14 * 24 * HOUR_MS;
/** Links in one question to GitHub, and how many questions an hour. The rest is asked about later. */
const AT_ONCE = 50;
const MAX_QUESTIONS_AN_HOUR = 60;
/** One GitHub couldn't be asked about yet is tried for so long. That is after the hour above has passed. */
const STILL_NEW_MS = 2 * HOUR_MS;

/** Says what it is, and nothing about whose board it is. */
const HEADERS = { "user-agent": "board/0.1 (link preview)", "accept-encoding": "identity" };

/** Null when it goes wrong. A preview is never worth more than that, and least of all the board. */
async function orNull<T>(what: () => T | Promise<T>): Promise<T | null> {
  try {
    return await what();
  } catch {
    return null;
  }
}

/** Lets go of the rest of an answer. That can fail too, when it is garbled. */
const drop = (res: Response) => void orNull(() => res.body?.cancel());

/** What comes of something, or an error once the time is up. */
function inTime<T>(signal: AbortSignal, what: Promise<T>): Promise<T> {
  return new Promise((yes, no) => {
    what.then(yes, no);
    if (signal.aborted) no(signal.reason);
    signal.addEventListener("abort", () => no(signal.reason), { once: true });
  });
}

/** Its first bytes, up to `max`, or null when there are more and `whole` is asked for. */
async function read(res: Response, max: number, whole: boolean): Promise<Uint8Array | null> {
  // Packed small it could be of any size
  const isPacked = !/^(?:identity)?$/i.test(res.headers.get("content-encoding") ?? "");
  if (isPacked || (whole && Number(res.headers.get("content-length") ?? 0) > max)) return drop(res), null;
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body ?? []) {
    parts.push(part);
    size += part.length;
    if (size > max) {
      if (whole) return null;
      break;
    }
  }
  return Buffer.concat(parts).subarray(0, max);
}

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", middot: "·", bull: "•", copy: "©", reg: "®", trade: "™", times: "×",
};

/** A line of plain text from what stood in a page, with nothing in it that can't be seen. */
export function plainLine(html: string | null | undefined, max: number): string | null {
  const said = (html ?? "")
    .replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));/gi, (all, hex, number, name) => {
      if (name) return NAMED[name.toLowerCase()] ?? all;
      const code = hex ? parseInt(hex, 16) : Number(number);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    });
  const text = visible(said);
  if (text.length <= max) return text || null;
  return `${text.slice(0, max).replace(/[\ud800-\udbff]$/, "").replace(/\s+\S{0,20}$/, "")}…`;
}

/** A title that is an address, or has one with a page behind it, would pass for where the link leads. */
const LIKE_AN_ADDRESS = /^\S+\.\p{L}{2,}$|:\/\/|[\p{L}\d]\.\p{L}{2,}(?:[/\u2044\u2215\u29f8\u2571]|\s*[›»>\\])/u;

/** What something calls itself, or null when that says nothing. */
export function titleOf(html: string | null | undefined): string | null {
  const title = plainLine(html, 160);
  // There are other dots than the usual one, which a browser takes for it
  const usual = title?.normalize("NFKC").replace(/(?<=[a-z\d])\u3002(?=[a-z])/gi, ".");
  return usual && !LIKE_AN_ADDRESS.test(usual) ? title : null;
}

/** Pages that stand in for the real one. */
const NOT_THE_PAGE = /^(?:sign|log)[- ]?(?:in|on)\b|^just a moment|^attention required|^access denied|^are you (?:a )?(?:human|robot)|^(?:error )?(?:40\d|50\d)\b|^(?:page )?not found/i;

/** What a page says about itself in its head. Nothing in it is run, and all of it is text from here on. */
export function wordsOf(html: string, url: string): PageWords | null {
  const said = new Map<string, string>();
  let title = "";
  let titles = 0;
  new HTMLRewriter()
    .on("meta", {
      element(el) {
        const name = (el.getAttribute("property") ?? el.getAttribute("name"))?.toLowerCase();
        const content = el.getAttribute("content");
        if (name && content && !said.has(name)) said.set(name, content.slice(0, 2_000));
      },
    })
    .on("title", {
      element: () => void titles++,
      // Drawings further down have titles too
      text: (part) => void (titles === 1 && title.length < 2_000 && (title += part.text)),
    })
    .transform(html);
  const found = titleOf(said.get("og:title")) ?? titleOf(said.get("twitter:title")) ?? titleOf(title);
  if (!found || NOT_THE_PAGE.test(found)) return null;
  const picture = plainLine(said.get("og:image:secure_url") ?? said.get("og:image") ?? said.get("og:image:url") ?? said.get("twitter:image"), 1_000);
  return { title: found, picture: picture && URL.canParse(picture, url) ? new URL(picture, url).href : null };
}

function textOf(bytes: Uint8Array, type: string): string {
  const start = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(start)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset as Bun.Encoding).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** Made small and written anew, so nothing is kept but what it looks like. Null when it isn't a wide picture. */
async function wide(bytes: Uint8Array): Promise<{ bytes: Uint8Array; info: ImageInfo } | null> {
  const was = sniffImage(bytes);
  // A Bun from before it could do this
  if (!was || !Bun.Image || was.width < 300 || was.width * was.height > MAX_PIXELS || hasTooManyPasses(bytes)) return null;
  const shape = was.width / was.height;
  if (shape < 1.3 || shape > 3) return null;
  const small = await shrink(bytes, { width: PICTURE_WIDTH, as: "webp" });
  const info = small && sniffImage(small);
  return info && { bytes: small, info };
}

const runGh: RunGh = async (args) => {
  const gh = Bun.which("gh");
  if (!gh) return null;
  const child = Bun.spawn([gh, ...args], {
    cwd: homedir(),
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 15_000,
  });
  // One it can't see makes it fail, with what it knows of the others
  return new Response(child.stdout).text();
};

/** One question to GitHub about all of these. Everything from an address goes along as a value. */
export function askGitHub(links: GitHubLink[]): string[] {
  const values: string[] = [];
  const types: string[] = [];
  const fields = links.map((l, i) => {
    const value = (name: string, type: "String" | "Int", to: string) => {
      types.push(`$${name}${i}: ${type}!`);
      // -F would read a file for a value that starts with @
      values.push(type === "Int" ? "-F" : "-f", `${name}${i}=${to}`);
      return `$${name}${i}`;
    };
    const what =
      l.kind === "commit"
        ? `object(expression: ${value("id", "String", l.id)}) { ... on Commit { title: messageHeadline } }`
        : l.kind === "release"
          ? `release(tagName: ${value("id", "String", l.id)}) { title: name }`
          : `issueOrPullRequest(number: ${value("id", "Int", l.id)}) { ... on Issue { title state } ... on PullRequest { title state isDraft } }`;
    return `r${i}: repository(owner: ${value("owner", "String", l.owner)}, name: ${value("repo", "String", l.repo)}) { viewerPermission isFork nameWithOwner about: ${what} }`;
  });
  return ["api", "graphql", "--hostname", "github.com", ...values, "-f", `query=query(${types.join(", ")}) { ${fields.join(" ")} }`];
}

interface GitHubSays {
  viewerPermission?: string | null;
  isFork?: boolean;
  nameWithOwner?: string;
  about?: { title?: string | null; state?: string; isDraft?: boolean } | null;
}

/**
 * Whether the human can write to a repo. A stranger can call theirs anything, but can't let somebody in
 * who doesn't accept it. There are two ways around that, so neither counts: a team that can write to a
 * private repo can write to everybody's forks of it, and the old address of a repo that was renamed
 * leads to it only until somebody else takes that name.
 */
const isOwn = ({ viewerPermission, isFork, nameWithOwner }: GitHubSays, { owner, repo }: GitHubLink): boolean =>
  ["WRITE", "MAINTAIN", "ADMIN"].includes(viewerPermission ?? "") && isFork === false && nameWithOwner?.toLowerCase() === `${owner}/${repo}`.toLowerCase();

/** What GitHub said about each, with null for what this `gh` can't see. Null when that is no answer to the question. */
export function readGitHub(out: string | null, links: GitHubLink[]): (PreviewFound | null)[] | null {
  let data: Record<string, GitHubSays | null> | null;
  try {
    data = JSON.parse(out ?? "").data ?? null;
  } catch {
    // Not signed in, or no network
    return null;
  }
  return data && links.map((link, i) => {
    const repo = data[`r${i}`];
    const about = repo?.about;
    const title = titleOf(about?.title?.replace(/&/g, "&amp;"));
    if (!about || !title) return null;
    const said = about.state?.toLowerCase();
    const state = said === "open" && about.isDraft ? "draft" : said;
    return { title, state: (["open", "draft", "merged", "closed"] as LinkState[]).find((s) => s === state) ?? null, own: isOwn(repo!, link) };
  });
}

/** Whether GitHub wouldn't look into the question as it was. Once it did there is `data`, also when that went wrong. */
function isRefused(out: string | null): boolean {
  try {
    const { data, errors } = JSON.parse(out ?? "");
    return data === undefined && Array.isArray(errors) && !errors.some((e) => /^(?:RATE_LIMIT|INSUFFICIENT_SCOPES)/.test(e?.type));
  } catch {
    return false;
  }
}

const notKept = (err: unknown) => console.error(`A link preview couldn't be kept: ${err instanceof Error ? err.message : err}`);

/** Counts what is done, and says no once that was so many times within an hour. */
class Hourly {
  private times: number[] = [];

  constructor(private readonly most: number) {}

  mayGoOn(now = Date.now()): boolean {
    this.times = this.times.filter((at) => at > now - HOUR_MS);
    return this.times.length < this.most && this.times.push(now) > 0;
  }
}

/**
 * Finds out what is behind the links in updates, in the background and as they arrive. Agents pick
 * those links, so a page is opened once at most, only when `mayOpen` says so, and only on the internet.
 */
export class LinkPreviews {
  private pages: { url: string; picture: boolean }[] = [];
  private readonly opened = new Hourly(MAX_AN_HOUR);
  private opening: Promise<void> | null = null;
  /** Links GitHub is asked about next, by address. */
  private readonly toAsk = new Map<string, GitHubLink>();
  /** Those it could make nothing of, though it could of others, and when that was. They would only hold up the rest again. */
  private readonly odd = new Map<string, number>();
  private readonly questions = new Hourly(MAX_QUESTIONS_AN_HOUR);
  private asking: Promise<void> | null = null;
  private stopped = false;
  private timer: ReturnType<typeof setInterval>;
  private readonly gh: RunGh;
  private readonly get: GetFrom;
  private readonly addresses: (url: string) => Promise<string[]>;
  private readonly networks: (() => string[]) | undefined;
  private readonly waitMs: number;

  constructor(
    private readonly db: BoardDb,
    private readonly isOn: () => boolean,
    private readonly changed: () => void,
    /** Where this board is, which it doesn't call. */
    private readonly boardUrl: () => string,
    opts: PreviewOptions = {}
  ) {
    this.gh = opts.gh ?? runGh;
    this.get = opts.get ?? fetchAt;
    this.addresses = opts.addresses ?? addressesOf;
    this.networks = opts.networks;
    this.waitMs = opts.waitMs ?? WAIT_MS;
    this.timer = setInterval(() => void this.refresh(), opts.refreshMs ?? REFRESH_MS);
    this.timer.unref?.();
  }

  /** An update came in, from an agent that may have the board ask others about its link. */
  arrived(post: Post): void {
    try {
      if (!this.goesOn() || !hasPreview(post)) return;
      const url = post.actionUrl!;
      const link = gitHubLink(url);
      if (link) {
        if (link.kind === "other" || this.isOdd(url)) return;
        this.db.notePreview(url, post.id);
        this.toAsk.set(url, link);
        void this.askAll();
      } else if (mayOpen(url) && this.pages.length < MAX_WAITING && this.db.notePreview(url, post.id)) {
        this.pages.push({ url, picture: post.images.length === 0 });
        void this.openAll();
      }
    } catch (err) {
      // The update itself is kept already
      notKept(err);
    }
  }

  /** Looks again at pull requests and issues that were still open, and at those GitHub couldn't be asked about. */
  async refresh(now = Date.now()): Promise<void> {
    await orNull(() => {
      if (!this.goesOn()) return;
      for (const url of this.db.openPreviews(new Date(now - STILL_ABOUT_MS).toISOString(), new Date(now - STILL_NEW_MS).toISOString())) {
        const link = gitHubLink(url);
        if (link && !this.isOdd(url, now)) this.toAsk.set(url, link);
      }
    });
    await this.askAll();
  }

  /** When there is nothing left to look at for now. */
  async idle(): Promise<void> {
    await Promise.all([this.opening, this.asking]);
  }

  stop(): void {
    this.stopped = true;
    this.pages = [];
    this.toAsk.clear();
    clearInterval(this.timer);
  }

  /** Asked before every step, since it can be turned off while a page is being opened. */
  private goesOn(): boolean {
    return !this.stopped && this.isOn();
  }

  /** Whether a link was given up on within the last hour. After that it gets another try. */
  private isOdd(url: string, now = Date.now()): boolean {
    if ((this.odd.get(url) ?? now) <= now - HOUR_MS) this.odd.delete(url);
    return this.odd.has(url);
  }

  /** Keeps what was found, or with null that GitHub was asked and doesn't show it. */
  private save(url: string, found: PreviewFound | null): void {
    try {
      if (this.goesOn() && (found ? this.db.savePreview(url, found) : this.db.disownPreview(url))) this.changed();
    } catch (err) {
      notKept(err);
    }
  }

  /** One question after the other. What comes in meanwhile goes into the next one together. */
  private askAll(): Promise<void> {
    if (this.toAsk.size === 0) return this.asking ?? Promise.resolve();
    this.asking ??= (async () => {
      while (this.toAsk.size > 0) {
        const next = [...this.toAsk].slice(0, AT_ONCE);
        for (const [url] of next) this.toAsk.delete(url);
        const said = await orNull(() => this.ask(next));
        if (!said?.answered) continue;
        for (const url of said.odd) {
          this.odd.set(url, Date.now());
          this.save(url, null);
        }
      }
    })().finally(() => {
      this.asking = null;
      return this.askAll();
    });
    return this.asking;
  }

  /**
   * Asks GitHub about all of these at once. When the question itself is what is wrong, it is asked about each
   * half, so one link never costs the others their titles. Gives whether there was an answer, and which were left.
   */
  private async ask(links: [url: string, link: GitHubLink][]): Promise<{ answered: boolean; odd: string[] }> {
    // Those left out are still noted, and `refresh` comes back to them
    if (!this.goesOn() || !this.questions.mayGoOn()) return { answered: false, odd: [] };
    let out: string | null = null;
    let started = true;
    try {
      out = await this.gh(askGitHub(links.map(([, link]) => link)));
    } catch {
      started = false;
    }
    const found = readGitHub(out, links.map(([, link]) => link));
    found?.forEach((one, i) => this.save(links[i]![0], one));
    // Without gh, a sign-in, a network or any questions left this hour, asking again won't change that
    if (started && !isRefused(out)) return { answered: found !== null, odd: [] };
    if (links.length === 1) return { answered: false, odd: [links[0]![0]] };
    const half = Math.ceil(links.length / 2);
    const [one, two] = [await this.ask(links.slice(0, half)), await this.ask(links.slice(half))];
    return { answered: one.answered || two.answered, odd: [...one.odd, ...two.odd] };
  }

  /** One after the other, so a lot of updates at once are no burst of requests. */
  private openAll(): Promise<void> {
    if (this.pages.length === 0) return this.opening ?? Promise.resolve();
    this.opening ??= (async () => {
      for (let next = this.pages.shift(); next; next = this.pages.shift()) {
        const { url, picture } = next;
        const found = await orNull(() => (this.opened.mayGoOn() ? this.open(url, picture) : null));
        if (found) this.save(url, found);
      }
    })().finally(() => {
      this.opening = null;
      return this.openAll();
    });
    return this.opening;
  }

  private async open(url: string, withPicture: boolean): Promise<PreviewFound | null> {
    const page = await this.follow(url, "text/html", mayOpen);
    if (!page) return null;
    const type = page.res.headers.get("content-type") ?? "";
    if (!/^(?:text\/html|application\/xhtml\+xml)\b/i.test(type)) return drop(page.res), null;
    const bytes = await read(page.res, MAX_PAGE_BYTES, false);
    const words = bytes && wordsOf(textOf(bytes, type), page.url);
    if (!words) return null;
    const { title, picture } = words;
    // Without its picture it is still worth a line
    return { title, image: withPicture && picture ? await orNull(() => this.picture(picture, page.url)) : null };
  }

  private async picture(url: string, page: string): Promise<PreviewFound["image"]> {
    const at = await this.follow(url, "image/webp,image/png,image/jpeg", (to) => mayOpenPicture(to, page));
    const bytes = at && (await read(at.res, MAX_PICTURE_BYTES, true));
    return bytes ? wide(bytes) : null;
  }

  /** Whether the board may call this address: on the internet, and not beside this computer. */
  private mayCall(ip: string): boolean {
    return isPublic(ip) && !isNearby(ip, this.networks?.());
  }

  /** Goes where a link leads, looking at every address on the way before it is called. */
  private async follow(url: string, accept: string, may: (url: string) => boolean): Promise<{ url: string; res: Response } | null> {
    const signal = AbortSignal.timeout(this.waitMs);
    for (let to = url, hops = 0; hops <= MAX_REDIRECTS && this.goesOn() && may(to) && hostOf(to) !== hostOf(this.boardUrl()); hops++) {
      const at = await inTime(signal, this.addresses(to));
      if (!this.goesOn() || at.length === 0 || !at.every((ip) => this.mayCall(ip))) return null;
      const res = await this.get(to, at, { headers: { ...HEADERS, accept }, redirect: "manual", signal, decompress: false } as RequestInit);
      if (res.status === 200) return { url: to, res };
      drop(res);
      const next = res.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(res.status) || !next || !URL.canParse(next, to)) return null;
      to = new URL(next, to).href;
    }
    return null;
  }
}
