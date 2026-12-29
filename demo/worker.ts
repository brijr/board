/**
 * The demo that anybody can try, on Cloudflare. Every visitor has a board of their own, which nobody else
 * can reach. It lives in memory. What they changed is kept until their hour is over, and then it is gone.
 *
 * In a browser a cookie says whose board it is. The iPhone app makes up an address of its own instead
 * (<something random>-demo.board.systems), since its widget and its Share menu don't share cookies with its page.
 */
import "./bun";
import { createHash } from "node:crypto";
import logos from "../dist/demo-site/logos.json";
import pictures from "../dist/demo-site/pictures.json";
import { MAX_IMAGE_BYTES, saysTooBig } from "../src/server/images";
import { loadSqlite } from "./sqlite";
import { ALONE, MOST_BYTES, refuse, ROUND_MS, Visit } from "./visit";

interface Env {
  ASSETS: { fetch: typeof fetch };
  VISITOR: { idFromName(name: string): object; get(id: object): { fetch(req: Request): Promise<Response & { webSocket?: CloudSocket }> } };
  /** Gone by itself at the time given with each. */
  KEPT: {
    get(key: string, as: "arrayBuffer"): Promise<ArrayBuffer | null>;
    put(key: string, value: Uint8Array, opts: { expiration: number }): Promise<void>;
  };
  PER_VISITOR: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  EVERYBODY: { limit(opts: { key: string }): Promise<{ success: boolean }> };
}
interface CloudSocket extends WebSocket {
  accept(): void;
}
interface Room {
  acceptWebSocket(socket: CloudSocket): void;
  getWebSockets(): CloudSocket[];
  waitUntil(work: Promise<unknown>): void;
}
declare const WebSocketPair: new () => [CloudSocket, CloudSocket];

const GET_YOUR_OWN = "https://board.systems";
const COOKIE = "visit";
/** When it began, then what nobody can guess. */
const ID = "[0-9a-z]{8}[0-9a-f]{24}";
const PERSONAL = new RegExp(`^(${ID})-demo\\.`);
/** A picture's kind and size are in its first part. The rest only counts for its name, and goes no further than here. */
const START_OF_PICTURE = 512 * 1024;
/** How long nothing has to happen before a board is put away, with somebody looking and without. */
const QUIET_MS = 10_000;
const ALONE_MS = 3_000;
/** The page takes a stream that says nothing for lost. */
const PING_MS = 25_000;
/** Cloudflare doesn't keep anything for less than a minute. */
const LEAST_KEPT_MS = 60_000;

const newId = () =>
  Date.now().toString(36).padStart(8, "0") + [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
/** Which of their hours it is. One that comes back starts over, in the rhythm they began with. */
function hourOf(id: string, now = Date.now()): { since: number; until: number } {
  const began = Math.min(parseInt(id.slice(0, 8), 36), now);
  const since = now - ((now - began) % ROUND_MS);
  return { since, until: since + ROUND_MS };
}

const plain = (text: string, status = 200) =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex" } });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const res = await answer(req, env);
    const alone = new Response(res.body, res);
    for (const [name, value] of Object.entries(ALONE)) alone.headers.set(name, value);
    return alone;
  },
};

async function answer(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const { pathname, hostname } = url;
  const personal = PERSONAL.exec(hostname)?.[1];
  const home = `${url.protocol}//${personal ? url.host.slice(personal.length + 1) : url.host}/`;
  const isApi = pathname.startsWith("/api/");
  // Somebody opened a link. A personal address is for one app, and what is behind /api isn't a page
  if (req.headers.get("sec-fetch-mode") === "navigate" && (personal || isApi || pathname !== "/")) return Response.redirect(home, 302);
  if (pathname === "/llms.txt") {
    return plain(`This is a demo of Board with made-up agents, for people to try. Agents can't join it.\nHow to set up a real one: ${GET_YOUR_OWN}\n`);
  }
  if (pathname === "/mcp") return refuse(`Agents can't join the demo. How to set up a Board of your own: ${GET_YOUR_OWN}`);

  if (!isApi) {
    if (pathname !== "/" && pathname !== "/index.html" && pathname !== "/app.html") return plain("Not found\n", 404);
    const file = await env.ASSETS.fetch(new Request(new URL(pathname === "/" ? "/index.html" : pathname, url), req));
    const page = new Response(file.body, file);
    if (!personal && !visitorOf(req)) page.headers.append("set-cookie", cookie(newId(), url));
    return page;
  }

  const from = req.headers.get("cf-connecting-ip") ?? "";
  const [one, all] = await Promise.all([env.PER_VISITOR.limit({ key: from }), env.EVERYBODY.limit({ key: "all" })]);
  if (!one.success || !all.success) return refuse("The demo is a bit busy. Try again in a minute.", 429);

  // The app asks this of any address it is given, before anybody has seen the board
  if (pathname === "/api/health" && req.method === "GET") return Response.json({ ok: true, host: "demo", mcpUrl: `${url.origin}/mcp`, demo: true });

  const known = personal ?? visitorOf(req);
  const id = known ?? newId();
  if (pathname === "/api/events" && !known) {
    // The page asks for several things at once, and they must all end up at the same board
    return new Response("retry: 400\n\n", { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "set-cookie": cookie(id, url) } });
  }
  const board = env.VISITOR.get(env.VISITOR.idFromName(id));
  const headers = new Headers(req.headers);
  headers.set("x-visitor", id);
  headers.delete("cookie");
  if (pathname === "/api/events" && req.method === "GET") return live(board, new Request(url, { headers }));

  headers.delete("x-picture");
  let body: Uint8Array<ArrayBuffer> | null = null;
  if (req.body && pathname === "/api/images") {
    const picture = saysTooBig(req) ? null : await readPicture(req.body);
    if (!picture) return refuse("Images can be up to 10 MB.", 413);
    headers.set("x-picture", picture.name);
    body = picture.start;
  } else if (req.body) body = await startOf(req.body, MOST_BYTES + 1);
  const res = await board.fetch(new Request(url, { method: req.method, headers, body }));
  if (known) return res;
  const first = new Response(res.body, res);
  first.headers.append("set-cookie", cookie(id, url));
  return first;
}

const visitorOf = (req: Request) => new RegExp(`(?:^|;\\s*)(?:__Host-)?${COOKIE}=(${ID})(?:;|$)`).exec(req.headers.get("cookie") ?? "")?.[1];

/** Until the browser closes, and only for telling one visitor's board from another's. */
function cookie(id: string, { protocol }: URL): string {
  const secure = protocol === "https:";
  return `${secure ? "__Host-" : ""}${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** The rest is never read. */
async function startOf(stream: ReadableStream<Uint8Array>, most: number): Promise<Uint8Array<ArrayBuffer>> {
  const start = new Start(most);
  const reader = stream.getReader();
  while (start.size < most) {
    const { done, value } = await reader.read();
    if (done) break;
    start.add(value);
  }
  void reader.cancel().catch(() => {});
  return start.bytes;
}

/** Its first part, and what the app calls it, which comes from all of it (`imageId`). Null when it is too large. */
async function readPicture(stream: ReadableStream<Uint8Array>): Promise<{ start: Uint8Array<ArrayBuffer>; name: string } | null> {
  const start = new Start(START_OF_PICTURE);
  const hash = createHash("sha256");
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { start: start.bytes, name: `img_${hash.digest("hex").slice(0, 20)}` };
    start.add(value);
    hash.update(value);
    if (start.size > MAX_IMAGE_BYTES) {
      void reader.cancel().catch(() => {});
      return null;
    }
  }
}

/** Holds on to the first bytes and counts them all. */
class Start {
  size = 0;
  private parts: Uint8Array[] = [];

  constructor(private most: number) {}

  add(part: Uint8Array): void {
    if (this.size < this.most) this.parts.push(part.slice(0, this.most - this.size));
    this.size += part.length;
  }

  get bytes(): Uint8Array<ArrayBuffer> {
    const all = new Uint8Array(Math.min(this.size, this.most));
    let at = 0;
    for (const part of this.parts) {
      all.set(part, at);
      at += part.length;
    }
    return all;
  }
}

/**
 * What changes on the board, as it changes. The page's stream ends here and a socket goes on from here to the
 * board, because a board may be put away while a socket is open, and costs nothing while it is.
 */
async function live(board: ReturnType<Env["VISITOR"]["get"]>, req: Request): Promise<Response> {
  req.headers.set("upgrade", "websocket");
  const res = await board.fetch(req);
  const socket = res.webSocket;
  if (!socket) return res;
  const encoder = new TextEncoder();
  let ping: ReturnType<typeof setInterval>;
  const stream = new ReadableStream({
    start(controller) {
      const end = () => {
        clearInterval(ping);
        try {
          controller.close();
        } catch {
          // It was closed from the other side
        }
      };
      socket.addEventListener("message", ({ data }) => controller.enqueue(encoder.encode(String(data))));
      socket.addEventListener("close", end);
      socket.addEventListener("error", end);
      ping = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), PING_MS);
      socket.accept();
    },
    cancel() {
      clearInterval(ping);
      socket.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" } });
}

/** One visitor's board, wherever Cloudflare runs it. It is put away whenever nothing happens on it. */
export class Visitor {
  private visit: Visit | null = null;
  private until = 0;
  private id = "";
  private opening: Promise<Visit> | null = null;
  /** What was saved last, for when it is needed again before this is gone too. */
  private saved: { until: number; file: Uint8Array } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** One per page that is open. */
  private streams = new Map<CloudSocket, ReadableStreamDefaultReader<Uint8Array>>();

  constructor(
    private room: Room,
    private env: Env
  ) {
    // Nothing in here has any business calling anybody
    globalThis.fetch = (async () => {
      throw new Error("Nothing leaves the demo.");
    }) as unknown as typeof fetch;
  }

  async fetch(req: Request): Promise<Response> {
    this.id = req.headers.get("x-visitor") ?? this.id;
    const visit = await this.open(new URL(req.url).origin);
    try {
      if (req.headers.get("upgrade") !== "websocket") return await visit.handle(req);
      const [theirs, ours] = Object.values(new WebSocketPair()) as [CloudSocket, CloudSocket];
      this.room.acceptWebSocket(ours);
      void this.follow(ours, visit);
      visit.welcome();
      return new Response(null, { status: 101, webSocket: theirs } as ResponseInit);
    } finally {
      this.restSoon();
    }
  }

  webSocketClose(socket: CloudSocket): void {
    void this.streams.get(socket)?.cancel();
    this.streams.delete(socket);
    // Not sent back by itself
    socket.close();
  }

  private open(url: string): Promise<Visit> {
    if (this.visit && Date.now() < this.until) return Promise.resolve(this.visit);
    return (this.opening ??= this.start(url).finally(() => (this.opening = null)));
  }

  private async start(url: string): Promise<Visit> {
    this.putAway();
    await loadSqlite();
    const { since, until } = hourOf(this.id);
    let file = this.saved?.until === until ? this.saved.file : null;
    // Not for one that only just began, which most are
    if (!file && Date.now() - since > ALONE_MS) {
      const kept = await this.env.KEPT.get(await this.key(until), "arrayBuffer").catch(() => null);
      file = kept && new Uint8Array(await unzip(kept));
    }
    this.until = until;
    this.visit = new Visit({ url, since, pictures, logos, saved: file });
    for (const socket of this.room.getWebSockets()) void this.follow(socket, this.visit);
    return this.visit;
  }

  /** The key says nothing about whose it is, not even to who can see the list of them. */
  private async key(until: number): Promise<string> {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.id));
    return `${until} ${[...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  /** Passes on what Board's own stream says. */
  private async follow(socket: CloudSocket, visit: Visit): Promise<void> {
    const res = await visit.live();
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    this.streams.set(socket, reader);
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        socket.send(decoder.decode(value, { stream: true }));
      }
    } catch {
      void reader.cancel().catch(() => {});
    }
  }

  private restSoon(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.rest(), this.room.getWebSockets().length > 0 ? QUIET_MS : ALONE_MS);
  }

  private rest(): void {
    if (!this.visit) return;
    if (Date.now() < this.until && this.visit.isBusy) return this.restSoon();
    this.putAway();
  }

  private putAway(): void {
    clearTimeout(this.timer);
    const { visit, until } = this;
    if (!visit) return;
    this.visit = null;
    for (const reader of this.streams.values()) void reader.cancel().catch(() => {});
    this.streams.clear();
    if (until <= Date.now()) this.saved = null;
    else if (visit.changed) {
      const file = visit.save();
      this.saved = { until, file };
      if (until - Date.now() > LEAST_KEPT_MS) this.room.waitUntil(this.keep(until, file));
    }
    visit.stop();
  }

  private async keep(until: number, file: Uint8Array): Promise<void> {
    try {
      await this.env.KEPT.put(await this.key(until), new Uint8Array(await zip(file)), { expiration: Math.floor(until / 1000) });
    } catch {
      // Then it is only here, and gone a little sooner
    }
  }
}

const through = (data: Uint8Array | ArrayBuffer, step: CompressionStream | DecompressionStream) =>
  new Response(new Response(data as BodyInit).body!.pipeThrough(step as unknown as TransformStream)).arrayBuffer();
const zip = (data: Uint8Array) => through(data, new CompressionStream("gzip"));
const unzip = (data: ArrayBuffer) => through(data, new DecompressionStream("gzip"));
