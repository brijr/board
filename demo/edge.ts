/** Where every request to the demo comes in: whose board it is for, and whether it may go there. */
import { createHash } from "node:crypto";
import { MAX_IMAGE_BYTES, saysTooBig } from "../src/server/images";
import { rejectCrossSite } from "../src/server/origin";
import { networks } from "../src/shared/networks";
import { hasRoom } from "./door";
import { ALONE, closed, MOST_BYTES, NOT_HERE, refuse, whole, works } from "./visit";
import { type CloudSocket, FULL, THERE, type VisitorEnv } from "./visitor";

interface Limit {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}
export interface Env extends VisitorEnv {
  ASSETS: { fetch(req: Request): Promise<Response> };
  VISITOR: { idFromName(name: string): object; get(id: object): { fetch(req: Request): Promise<Response & { webSocket?: CloudSocket }> } };
  PER_HOME: Limit;
  PER_BLOCK: Limit;
}

const GET_YOUR_OWN = "https://board.systems";
const COOKIE = "visit";
/** When it began, then what nobody can guess. */
const ID = "[0-9a-z]{8}[0-9a-f]{24}";
const PERSONAL = new RegExp(`^(${ID})-demo\\.`);
/** A picture's kind and size are in its first part. The rest only counts for its name, and goes no further than here. */
const START_OF_PICTURE = 512 * 1024;
/** What a visitor may say to their board in a header. Everything else stays here, whatever it means to a server. */
const PASSED_ON = ["accept", "content-type", "origin", "sec-fetch-mode", "sec-fetch-site"];
/** The page takes a stream that says nothing for lost. */
const PING_MS = 25_000;
/** How much may wait for somebody who doesn't take it. That is several boards with all that fits on them. */
const MOST_BEHIND = 4 * 1024 * 1024;

const newId = () =>
  Date.now().toString(36).padStart(8, "0") + [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");

const plain = (text: string, status = 200) =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex" } });

export async function edge(req: Request, env: Env): Promise<Response> {
  const res = await answer(req, env);
  const alone = new Response(res.body, res);
  for (const [name, value] of Object.entries(ALONE)) alone.headers.set(name, value);
  return alone;
}

async function answer(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const { pathname, hostname } = url;
  const personal = PERSONAL.exec(hostname)?.[1];
  const front = `${url.protocol}//${personal ? url.host.slice(personal.length + 1) : url.host}/`;
  const isApi = pathname.startsWith("/api/");
  // Somebody opened a link. A personal address is for one app, and what is behind /api isn't a page
  if (req.headers.get("sec-fetch-mode") === "navigate" && (personal || isApi || pathname !== "/")) return Response.redirect(front, 302);
  if (pathname === "/llms.txt") {
    return plain(`This is a demo of Board with made-up agents, for people to try. Agents can't join it.\nHow to set up a real one: ${GET_YOUR_OWN}\n`);
  }
  if (pathname === "/mcp") return refuse(`Agents can't join the demo. How to set up a Board of your own: ${GET_YOUR_OWN}`);

  // The rest are files, which Cloudflare sends without asking here
  if (!isApi && pathname !== "/") return plain("Not found\n", 404);
  // Before anything is counted, or another website could use up the demo with its own visitors
  const elsewhere = whyElsewhere(req, url);
  if (elsewhere) return refuse(elsewhere);

  const from = networks(req.headers.get("cf-connecting-ip") ?? "");
  const [home, block] = from;
  const known = personal ?? visitorOf(req);
  const id = known ?? newId();
  const board = env.VISITOR.get(env.VISITOR.idFromName(id));
  const within = await Promise.all([env.PER_HOME.limit({ key: home }), env.PER_BLOCK.limit({ key: block })]);
  const isBusy = within.some(({ success }) => !success);
  const isFull = async () =>
    !(await hasRoom(env.DOOR, from.join(" "))) && !(known && (await board.fetch(new Request(new URL(THERE, url), { headers: { "x-visitor": id } }))).ok);

  if (!isApi) {
    if (isBusy || (await isFull())) return fullPage();
    const file = await env.ASSETS.fetch(new Request(new URL("/index.html", url), { headers: req.headers }));
    const page = new Response(file.body, file);
    if (!known) page.headers.append("set-cookie", cookie(id, url));
    return page;
  }
  if (isBusy) return refuse("The demo is a bit busy. Try again in a minute.", 429);

  // The app asks this of any address it is given, before anybody has seen the board
  if (pathname === "/api/health" && req.method === "GET") {
    return (await isFull()) ? closed(FULL, 503) : Response.json({ ok: true, host: "demo", mcpUrl: `${url.origin}/mcp`, demo: true });
  }
  // Nobody gets a board for a look around
  if (!works(req.method, pathname)) return refuse(NOT_HERE);
  if (pathname === "/api/events" && !known) {
    // The page asks for several things at once, and they must all end up at the same board
    return new Response("retry: 400\n\n", { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "set-cookie": cookie(id, url) } });
  }

  const headers = new Headers({ "x-visitor": id, "x-from": from.join(" ") });
  for (const name of PASSED_ON) if (req.headers.has(name)) headers.set(name, req.headers.get(name)!);
  if (pathname === "/api/events") return live(board, new Request(url, { headers }));

  let body: Uint8Array<ArrayBuffer> | null = null;
  if (req.body && pathname === "/api/images") {
    const picture = saysTooBig(req) ? null : await readPicture(req.body);
    if (!picture) return refuse("Images can be up to 10 MB.", 413);
    headers.set("x-picture", picture.name);
    body = picture.start;
  } else if (req.body) body = await startOf(req.body, MOST_BYTES + 1);
  // All of it at once, since the board is awake until it has said everything
  const res = await whole(await board.fetch(new Request(url, { method: req.method, headers, body })));
  if (known) return res;
  const first = new Response(res.body, res);
  first.headers.append("set-cookie", cookie(id, url));
  return first;
}

/** Why it isn't for what another website makes a browser send. A link may lead here, and to a page of its own. */
function whyElsewhere(req: Request, url: URL): string | null {
  const isInside = /^(iframe|frame|embed|object|fencedframe)$/.test(req.headers.get("sec-fetch-dest") ?? "");
  return isInside ? "The demo only opens as a page of its own." : rejectCrossSite(req, url.origin);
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
  if (!socket) return whole(res);
  const encoder = new TextEncoder();
  let ping: ReturnType<typeof setInterval>;
  let isOver = false;
  const source: UnderlyingDefaultSource<Uint8Array> = {
    start(controller) {
      const end = () => {
        isOver = true;
        clearInterval(ping);
        try {
          controller.close();
        } catch {
          // It was closed from the other side
        }
      };
      socket.addEventListener("message", ({ data }) => {
        if (isOver) return;
        controller.enqueue(encoder.encode(String(data)));
        if (controller.desiredSize! > -MOST_BEHIND) return;
        // The page comes back by itself, and gets the board as it is then
        isOver = true;
        clearInterval(ping);
        socket.close();
        controller.error(new Error("Too far behind."));
      });
      socket.addEventListener("close", end);
      socket.addEventListener("error", end);
      ping = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), PING_MS);
      socket.accept();
    },
    cancel() {
      isOver = true;
      clearInterval(ping);
      socket.close();
    },
  };
  const stream = new ReadableStream(source, new ByteLengthQueuingStrategy({ highWaterMark: 0 }));
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" } });
}

/** In the place of the demo while it can't take anybody else. Looks like what Board shows when it can't be reached. */
const fullPage = () =>
  new Response(
    `<!doctype html>
<html lang="en">
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="color-scheme" content="light dark" />
<title>Board demo</title>
<style>
  body { margin: 0 auto; max-width: 42rem; padding: calc(env(safe-area-inset-top) + 72px) 20px 0; font: 15px/1.45 -apple-system, system-ui, sans-serif; background: Canvas; color: CanvasText; }
  h1 { margin: 0 0 4px; font-size: 20px; line-height: 28px; }
  p { margin: 0 0 16px; max-width: 40ch; opacity: .65; }
  div { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 20px; }
  a { display: inline-flex; align-items: center; min-height: 44px; color: inherit; }
  a[href="/"] { padding: 0 18px; border-radius: 12px; background: CanvasText; color: Canvas; font-weight: 500; text-decoration: none; }
</style>
<h1>The demo is full right now</h1>
<p>A lot of people are trying it. Try again later, or get a Board of your own.</p>
<div><a href="/">Try again</a> <a href="${GET_YOUR_OWN}">Get your own</a></div>
</html>`,
    { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "600", "x-robots-tag": "noindex" } }
  );
