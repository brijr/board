/**
 * One visitor's board: Board's own server with made-up agents on it. It is all in memory, and starts over
 * every hour. Nothing leaves it, whatever a visitor or the code in here asks for.
 */
import { Database } from "bun:sqlite";
import { handleApiRequest } from "../src/server/api";
import { BoardDb } from "../src/server/db";
import { BoardHub, byHuman, type HubEvent } from "../src/server/hub";
import { imageId } from "../src/server/image-files";
import { type ImageInfo, sniffImage } from "../src/server/images";
import { rejectCrossSite } from "../src/server/origin";
import type { WhoCalls } from "../src/server/own-devices";
import { PushSender } from "../src/server/push";
import { STILL_NEEDED } from "../src/shared/tasks";
import type { AccessState } from "../src/shared/access";
import type { ProjectLogo } from "../src/shared/logos";
import type { CreatePostInput, Reply, T3Thread } from "../src/shared/types";
import { fill, HOST, minutesAgo, PretendT3, saveFound, type T3Now } from "./fill";
import { idleThreads, type Shot, threads } from "./posts";
import { arrivals, finished, HEARD, HEARD_IN_THREAD, publicPosts, reactions, type Says, STILL } from "./public";

/** How long anything a visitor does is kept, at most. */
export const ROUND_MS = 60 * 60_000;
/** More than anybody taps in an hour, and too little to keep things in. */
const MOST_CHANGES = 400;
/** The longest thing to write is a task's instructions. */
export const MOST_BYTES = 48 * 1024;
/** In all. Every open page gets the whole board whenever something changes, and a board has only so much memory. */
export const MOST_IN_ALL = 128 * 1024;
/** Where in the database the rest of a visit is. */
const REST = "demo";

/** What was drawn for a made-up screenshot. */
export interface Picture {
  id: string;
  mime: string;
  width: number;
  height: number;
}
export type Pictures = Record<string, Picture>;
export const pictureName = (shot: Shot): string => [shot[0], shot[1], shot[2] ?? 0].join(" ");

/** The demo opens only as a page of its own too. In every answer, and with the files. */
export const ALONE = { "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" };

/** What works in the demo as it does on any board. */
const WORKS: Array<[methods: string, path: RegExp]> = [
  ["GET", /^\/api\/(state|events|posts|push|push\/waiting|access|t3\/threads)$/],
  ["GET", /^\/api\/(posts|sent)\/\w+$/],
  ["POST", /^\/api\/(posts|tasks|images|settings|always-yes|t3\/action)$/],
  ["POST", /^\/api\/posts\/\w+\/(replies|dismiss|resolve|todo|nudge)$/],
  ["POST", /^\/api\/items\/[^/]+\/dismiss$/],
  ["POST", /^\/api\/tasks\/\w+\/reopen$/],
  ["PATCH DELETE", /^\/api\/tasks\/\w+$/],
  // There is never one to end, and the app may ask for it
  ["DELETE", /^\/api\/push\/subscription$/],
];

export const works = (method: string, pathname: string): boolean =>
  WORKS.some(([methods, path]) => methods.split(" ").includes(method) && path.test(pathname));

/** What the page adds to an address, and the app adds nothing. Board knows more than that, and could be asked to wait with it. */
const ADDED: Record<string, string[]> = { "/api/posts": ["cursor", "limit", "q", "repo", "kind"] };

/** The address without anything else. */
function known(url: URL): URL {
  const plain = new URL(url.pathname, url);
  for (const name of ADDED[url.pathname] ?? []) {
    const value = url.searchParams.get(name);
    if (value !== null) plain.searchParams.set(name, value);
  }
  return plain;
}

/** All of an answer, so nothing stays open for somebody who takes it slowly. One without an end is broken off with the signal. */
export async function whole(res: Response, signal?: AbortSignal): Promise<Response> {
  if (!res.body) return res;
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const end = () => void reader.cancel().catch(() => {});
  if (signal?.aborted) end();
  signal?.addEventListener("abort", end);
  const parts: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Response(parts.length > 0 ? Buffer.concat(parts) : null, res);
    parts.push(value);
  }
}

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
export const refuse = (error: string, status = 403) => json({ error }, status);
/** Nothing works any more for now. The page shows why, and doesn't ask again so soon. */
export const closed = (error: string, status: number) => json({ error, closed: true }, status);
export const A_LOT = "That's a lot for one demo. It starts over within the hour.";
export const TOO_LONG = "That took too long. Try again.";
export const NOT_HERE = "That doesn't work in the demo. It does on a Board of your own.";

/** Whoever is here is the human. There are no devices to tell apart, so nothing has to be confirmed on one. */
const VISITOR: WhoCalls = {
  certain: false,
  device: async () => null,
  isEnough: async () => true,
  asHuman: async () => ({ device: "" }),
  mayChange: async (_, apply) => (apply?.(), null),
  unknown: async () => refuse(NOT_HERE),
};

export class Visit {
  readonly hub: BoardHub;
  /** Whether there is anything to keep. */
  changed = false;
  private db: Database;
  private t3: PretendT3;
  private changes: number;
  private written: number;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private isStopped = false;

  constructor(opts: {
    /** Where the visitor sees it. */
    url: string;
    /** When this hour of theirs began. */
    since: number;
    pictures: Pictures;
    /** Those in the projects' folders, by project. */
    logos: Record<string, ProjectLogo>;
    /** What `save` gave, earlier in the same hour. */
    saved?: Uint8Array | null;
    /** For tests, which don't wait: how many milliseconds a second takes. */
    second?: number;
  }) {
    this.second = opts.second ?? 1000;
    this.picture = (shot) => opts.pictures[pictureName(shot)]!.id;
    this.db = opts.saved ? Database.deserialize(opts.saved) : new Database(":memory:");
    const board = new BoardDb(this.db);
    this.hub = new BoardHub(board, {
      hubHost: HOST,
      boardUrl: opts.url,
      demo: true,
      push: new PushSender(board, { allow: () => false }),
      // Nobody checks in here, and what works keeps working for as long as this lasts
      nodeOnlineTtlSeconds: ROUND_MS / 500,
      presenceTtlMinutes: 180,
      quietAfterMinutes: 180,
      t3ActiveWindowMinutes: 180,
      deliveryGraceMs: 2 * this.second,
    });
    // There are no folders to look in. Like the pictures, each logo is a file next to the page
    this.hub.logos.of = (root) => opts.logos[root.split("/").at(-1)!] ?? null;
    const kept = opts.saved ? (JSON.parse(board.getSetting(REST)!) as { t3: T3Now; changes: number; written: number }) : null;
    this.changes = kept?.changes ?? 0;
    this.written = kept?.written ?? 0;
    this.t3 = new PretendT3(this.hub, kept?.t3 ?? PretendT3.begin([...threads, ...idleThreads], [], opts.since), {
      onSent: (thread, text) => this.wasSent(thread, text),
      onStarted: (thread) => this.wasStarted(thread),
    });
    if (!kept) {
      board.atomic(() => {
        // The pictures themselves are files next to the page
        for (const { id, ...info } of Object.values(opts.pictures)) this.note(id, info as ImageInfo, opts.since);
        let n = 0;
        fill(this.hub, publicPosts, { now: opts.since, name: () => `demo${++n}`, picture: this.picture });
        this.t3.sync();
      });
      // Or the first look would announce them all
      for (const { id } of this.hub.getState().needsYou) board.markAlertNotified(id);
    }
    this.hub.subscribe((event) => this.heard(event));
  }

  private second: number;
  /** What a made-up screenshot is called. */
  private picture: (shot: Shot) => string;

  /** Whether something is about to happen by itself, so it can't be put away yet. */
  get isBusy(): boolean {
    return this.timers.size > 0 || this.hub.db.listDeliveries().some((d) => d.nextAt !== null);
  }

  async handle(req: Request): Promise<Response> {
    const url = known(new URL(req.url));
    const { method, headers, signal } = req;
    if (!works(method, url.pathname)) return refuse(NOT_HERE);
    if (this.isStopped) return refuse(TOO_LONG, 503);
    const elsewhere = rejectCrossSite(req, this.hub.boardUrl);
    if (elsewhere) return refuse(elsewhere);
    if (url.pathname === "/api/access") return json({ addresses: [], you: null, entries: [] } satisfies AccessState);
    // The app and the page always say where they are from, and an agent has nothing to do here
    if (method !== "GET" && !req.headers.has("origin")) return refuse("Agents can't join the demo. They can join a Board of your own.");
    if (method !== "GET") {
      if (this.changes >= MOST_CHANGES) return refuse(A_LOT, 429);
      this.changes++;
      this.changed = true;
    }
    if (url.pathname === "/api/images") return this.lookAt(req);
    let body: string | undefined;
    if (method !== "GET") {
      const text = await req.text();
      if (text.length > MOST_BYTES) return refuse("That is too long for the demo.", 413);
      const written = this.written + Buffer.byteLength(text);
      if (written > MOST_IN_ALL) return refuse(A_LOT, 429);
      this.written = written;
      body = withoutCallback(text);
    }
    const asked = new Request(url, { method, headers, body, signal });
    return (await handleApiRequest(asked, url, this.hub, async () => null, VISITOR)) ?? refuse(NOT_HERE);
  }

  /** What Board keeps telling the page while it is open. Only the page gets it, so with the logos and with what is behind the links. */
  live(): Promise<Response> {
    return this.handle(new Request(`${this.hub.boardUrl}/api/events`, { headers: { "sec-fetch-site": "same-origin" } }));
  }

  /** What kind of picture it is, and never the picture: SQLite wouldn't wipe what is taken out again. */
  private note(id: string, { mime, width, height }: ImageInfo, now = Date.now()): void {
    this.db
      .query("INSERT OR IGNORE INTO images (id, created_at, mime, width, height, data) VALUES (?1, ?2, ?3, ?4, ?5, x'')")
      .run(id, minutesAgo(0, now), mime, width, height);
  }

  /** The agents can't look at a picture, so nothing more is needed. */
  private async lookAt(req: Request): Promise<Response> {
    const bytes = new Uint8Array(await req.arrayBuffer());
    const info = sniffImage(bytes);
    if (!info) return refuse("That isn't a PNG, JPEG, GIF or WebP image.", 400);
    // Of a large one, only the first part gets here
    const id = req.headers.get("x-picture") ?? imageId(bytes);
    this.note(id, info);
    return json({ id, width: info.width, height: info.height, url: `${this.hub.boardUrl}/api/images/${id}` }, 201);
  }

  /** The first time somebody looks at a new board, something comes in while they do. */
  welcome(): void {
    if (this.hub.db.getSetting("demo-welcome")) return;
    this.hub.db.setSetting("demo-welcome", "1");
    for (const { after, post } of arrivals) this.later(after, () => this.post(post));
  }

  /** Everything there is, to go on from in the same hour. */
  save(): Uint8Array {
    this.hub.db.setSetting(REST, JSON.stringify({ t3: this.t3.now, changes: this.changes, written: this.written }));
    this.changed = false;
    return this.db.serialize();
  }

  /** Nothing goes on after this. */
  stop(): void {
    this.isStopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.hub.stop();
    this.db.close();
  }

  // ------------------------------------------------------------ the agents

  private later(seconds: number, run: () => void): void {
    if (this.isStopped) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.changed = true;
      run();
    }, seconds * this.second);
    this.timers.add(timer);
  }

  private post({ shots, found, ...post }: CreatePostInput & Says): void {
    const made = this.hub.createPost({ host: HOST, source: "mcp", images: shots?.map(this.picture), ...post });
    if (!found) return;
    saveFound(this.hub, made, found, this.picture);
    this.hub.changed();
  }

  private heard({ type, data }: HubEvent): void {
    if (type !== "reply") return;
    const reply = data as Reply;
    const post = byHuman(reply) && this.hub.db.getPost(reply.postId);
    if (!post || post.agent === "you") return;
    const { id, agent, repo, threadId, message } = post;
    const says = (text: string) => this.hub.createReply({ postId: id, author: agent, message: text, source: "mcp" });
    // One without a thread reads it when it looks at the board
    if (!threadId) this.later(3, () => this.hub.pickedUp([id]));
    if (reply.message === STILL_NEEDED) return this.later(6, () => says(STILL));
    const reaction = reactions.find(({ about }) => message.startsWith(about));
    const next = reaction?.answers[reply.message];
    if (next) return this.later(7, () => this.post({ agent, repo, threadId, ...next }));
    // In your own words, or a pick from several
    if (post.resolvedAt && post.state !== "todo") this.later(6, () => says(HEARD));
  }

  private wasSent(thread: T3Thread, text: string): void {
    // What was written on a post comes back from there
    if (/^\[Board /.test(text)) return;
    this.later(4, () => this.t3.goesOn(thread.id, { runStatus: "running", latestMessage: HEARD_IN_THREAD }));
    this.later(16, () => this.t3.goesOn(thread.id, { runStatus: thread.runStatus }));
  }

  private wasStarted({ id, title, projectTitle }: T3Thread): void {
    this.later(5, () => this.t3.goesOn(id, { latestMessage: "Reading the code" }));
    this.later(12, () => this.t3.goesOn(id, { latestMessage: "Running the tests" }));
    this.later(18, () => {
      this.t3.goesOn(id, { runStatus: "completed", latestMessage: "Done." });
      this.post({ agent: "claude", repo: projectTitle, state: "done", message: finished(title) });
    });
  }
}

/** Board calls that address when a post is answered, and the demo calls nobody. */
function withoutCallback(text: string): string {
  try {
    const { callbackUrl: _, callbackSecret: __, ...rest } = JSON.parse(text) as Record<string, unknown>;
    return JSON.stringify(rest);
  } catch {
    return text;
  }
}
