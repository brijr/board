/**
 * Stands in front of everything the server answers, on every address it listens on.
 *
 * On this computer and on the tailnet, being there is the permission, as it always was. From any other
 * network nothing gets past here without a key. What decides is the listener a request came in through
 * and the connection itself. A header can only ever make this stricter.
 */
import { networkInterfaces } from "node:os";
import { bareIp, isLoopback, isPrivate, isTailnet } from "../shared/addresses";
import type { AccessKind, AccessState } from "../shared/access";
import { whyNotName } from "../shared/reserved-names";
import { type Access, Guesses, isFromLink, type Who } from "./access";
import type { BoardHub } from "./hub";
import { Caller, fromPage, OwnDevices } from "./own-devices";
import { saysTooBig } from "./images";
import { rejectCrossSite, rejectOtherName } from "./origin";
import { OwnNames } from "./own-names";
import { PeerLookup } from "./peers";
import type { ScopeContext } from "./scope";
import { deviceName, HOW_TO_GET_IN, signInWithCode } from "./signin-page";
import { whyNotCall } from "./webhook";

export type Server = ReturnType<typeof Bun.serve>;

/** Someone from another network, let in with a key. */
export interface Visit {
  who: Who;
  /** The board as they reached it, which is not where the tailnet does. */
  boardUrl: string;
  /** The key an agent sent, to put in the commands it is given. */
  key: string | null;
}

/** What kind of listener it is. */
interface At {
  /** For other networks, so nobody is at home on it. */
  network?: boolean;
  /** For one scope, from where access can't be changed. */
  scope?: ScopeContext;
  /** It has a certificate. */
  secure?: boolean;
}

/** `caller` says which device of the human's a request is from, if any. */
export type Handler = (req: Request, server: Server, caller: Caller, visit?: Visit) => Promise<Response>;

export interface GuardOptions {
  hub: BoardHub;
  access: Access;
  /** Every name an agent is likely to try when looking for instructions. */
  isInstructions: (pathname: string) => boolean;
  /** Where the board can be opened on other networks right now. */
  addresses: () => string[];
  /** What this computer is called. */
  names?: OwnNames;
  /** Who is on the tailnet. */
  peers?: PeerLookup;
  helper?: Helper;
}

/** Board only opens as a page of its own. Browsers show nothing of it inside another one. */
function onItsOwn(res: Response): Response {
  res.headers.set("x-frame-options", "DENY");
  // Next to what the answer allows already. A browser goes by all of them
  res.headers.append("content-security-policy", "frame-ancestors 'none'");
  return res;
}

type Routes = ReadonlyArray<[method: string, path: RegExp]>;
/**
 * All that an agent's key opens. A route that isn't here is for people only, so a new one is closed to
 * agents until somebody decides otherwise.
 */
const FOR_AGENTS: Routes = [
  ["GET", /^\/install(\.sh)?$/],
  ["GET POST DELETE", /^\/mcp$/],
  ["GET", /^\/api\/(health|state|posts|search|read|inbox|decisions|tasks|events|events\/agent|hooks|t3\/threads)$/],
  ["GET", /^\/api\/(posts|images|icons)\/[^/]+$/],
  ["POST", /^\/api\/(posts|tasks|images|hooks|t3\/action)$/],
  ["POST", /^\/api\/posts\/[^/]+\/(replies|resolve|take|delivery-ack)$/],
  ["POST DELETE", /^\/api\/posts\/[^/]+\/wake-me$/],
  ["POST", /^\/api\/tasks\/[^/]+\/(done|withdraw)$/],
  ["POST", /^\/api\/hooks\/[^/]+\/test$/],
  ["DELETE", /^\/api\/hooks\/[^/]+$/],
];

/** And a machine's. It says what its T3 does, and asks whether the board really wants something done there. */
const FOR_MACHINES: Routes = [
  ["GET", /^\/api\/health$/],
  ["POST", /^\/api\/(nodes\/sync|t3\/confirm)$/],
];

const opens = (routes: Routes, method: string, pathname: string) =>
  routes.some(([methods, path]) => methods.split(" ").includes(method) && path.test(pathname));

/** Whether a key may do this. A person's may do everything, as they can at home. */
export const keyMay = (kind: AccessKind, method: string, pathname: string): boolean =>
  kind === "person" || opens(kind === "agent" ? FOR_AGENTS : FOR_MACHINES, method, pathname);

const whyNot = (kind: AccessKind, method: string, pathname: string): string =>
  kind === "machine"
    ? "A machine's key only shows its T3 threads here. An agent on it needs a key of its own. To get one, ask your human to run: board access add <name>."
    : opens(FOR_MACHINES, method, pathname)
      ? "An agent's key can't join a machine. Your human makes a key for that in Settings, under Other networks, or with: board access add-machine <name>."
      : `An agent's key can't do this (${method} ${pathname}). Only the human can, on the board itself.`;

/**
 * The address a request comes from. When a program on this computer passed it on, that is what the
 * program says: the last one in the list, since whatever a caller wrote itself comes before it. There is
 * one for every header that says it, because a proxy may set one and let the caller have another, and
 * then they all have to be at home. Empty when it was passed on without saying for whom.
 */
export function callerAddresses(req: Request, socketIp: string | undefined, isOwn = isLoopback): string[] {
  const ip = bareIp(socketIp);
  if (!isOwn(ip)) return [ip];
  const said = ["x-forwarded-for", "x-real-ip"].map((name) => req.headers.get(name)).filter((value) => value !== null);
  if (said.length > 0 && !req.headers.has("forwarded")) return said.map((value) => bareIp(value.split(",").at(-1)));
  return PASSED_ON.some((name) => req.headers.has(name)) ? [""] : [ip];
}

const PASSED_ON = ["forwarded", "via", "x-forwarded-host", "x-forwarded-proto"];

/**
 * The board's own Tailscale programs, started by it. They only pass on callers from a tailnet, which can
 * be another one than this computer's.
 */
export interface Helper {
  /** What they send to show that it is them. */
  key: string;
  /** One is from an earlier version and doesn't send it. */
  old: boolean;
  /** There is one, so whatever else passes somebody on from here doesn't say for certain who it is. */
  used?: boolean;
}
const HELPER_HEADER = "x-board-helper";

/** Whether an address is this computer's. */
const isThisComputer = (ip: string) =>
  isLoopback(ip) || Object.values(networkInterfaces()).some((all) => all?.some(({ address }) => address === ip));

const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const refuse = (status: number, error: string, more: Record<string, string> = {}) =>
  Response.json({ error }, { status, headers: { ...headers, ...more } });
const json = (data: unknown, status = 200) => Response.json(data, { status, headers });

const COOKIE_SECONDS = 400 * 24 * 3600;
/** How often to look whether the command line removed a key, which it does behind the server's back. */
const CHECK_MS = 2000;
const MAX_CODE_BODY = 1024;

export class Guard {
  /** Live streams by the key they came in with, to end them when it goes. */
  private streams = new Map<string, Set<() => void>>();
  private timer: ReturnType<typeof setInterval>;
  private swept = "";
  /** Apart, so an agent with an old key doesn't keep a person on the same computer from signing in. */
  private keys = new Guesses();
  private codes = new Guesses();
  /** By connection. A program that passes others on can be made to say that each try is somebody else's. */
  private connections = new Guesses(100);
  private names: OwnNames;
  private peers: PeerLookup;
  readonly own: OwnDevices;

  constructor(private opts: GuardOptions) {
    this.peers = opts.peers ?? new PeerLookup();
    this.own = new OwnDevices(opts.access, this.peers, opts.hub);
    this.names = opts.names ?? new OwnNames(this.peers);
    // Also while nobody calls, since alerts and web hooks go out without that
    this.timer = setInterval(() => {
      this.own.tick();
      this.own.followCheck();
      if (opts.access.version() === this.swept) return;
      this.sweep();
      opts.hub.changed();
    }, CHECK_MS);
    this.timer.unref?.();
  }

  /** What a listener answers with. */
  wrap(handler: Handler, at: At = {}) {
    const answer = async (req: Request, server: Server): Promise<Response> => {
      const socketIp = bareIp(server.requestIP(req)?.address);
      const said = callerAddresses(req, socketIp, isThisComputer);
      const fromHere = isThisComputer(socketIp);
      const { helper } = this.opts;
      const vouched = fromHere && helper !== undefined && (helper.old || req.headers.get(HELPER_HEADER) === helper.key);
      req.headers.delete(HELPER_HEADER);
      const stranger = await this.stranger(said, vouched);
      const from = stranger ?? said[0]!;
      if (!at.network && stranger === undefined) {
        const caller = this.own.caller(req, {
          ip: said.every((ip) => ip === from) ? from : "",
          certain: !fromHere || vouched || !helper?.used,
          here: said.every(isThisComputer),
          scoped: at.scope !== undefined,
          port: server.port ?? 0,
        });
        return caller.answer(await this.atHome(req, server, handler, caller, from, socketIp, at.scope));
      }
      try {
        return await this.fromOutside(req, server, handler, socketIp, from, at);
      } catch (err) {
        // What Bun shows by itself has the source code in it
        if (!URL.canParse(req.url)) return refuse(400, "That is no address.");
        console.error(err);
        return refuse(500, "Something went wrong in Board. Its log says what.");
      }
    };
    return async (req: Request, server: Server) => onItsOwn(await answer(req, server));
  }

  /** The first of these addresses that isn't this computer's or on the tailnet. */
  private async stranger(addresses: string[], vouched: boolean): Promise<string | undefined> {
    for (const ip of addresses) {
      if (isLoopback(ip) || (isTailnet(ip) && (vouched || (await this.peers.isOnTailnet(ip))))) continue;
      return ip;
    }
  }

  private async atHome(
    req: Request,
    server: Server,
    handler: Handler,
    caller: Caller,
    from: string,
    socketIp: string,
    scope?: ScopeContext
  ): Promise<Response> {
    const boardUrl = scope?.boardUrl ?? this.opts.hub.boardUrl;
    const refused = (await rejectOtherName(req, boardUrl, this.names)) ?? rejectCrossSite(req, boardUrl);
    if (refused) return refuse(403, refused);
    const url = new URL(req.url);
    // A code from this computer lets a device in here too, when none is left to confirm it on
    if (url.pathname === "/signin" && req.method === "GET" && !scope) return signInWithCode(200);
    if (!isAccessPath(url.pathname)) return handler(req, server, caller);
    if (scope) return refuse(403, "Access is only for the primary board.");
    // The same way as everywhere else here: agents' tools don't send these
    const human = fromPage(req);
    if (url.pathname === "/api/access/signin") {
      const typed = await this.readCode(req, from, socketIp);
      if (typed instanceof Response) return typed;
      if (!this.opts.access.spend(typed)) return this.wrongCode(typed, from, socketIp);
      this.codes.forget(from);
      await caller.admit();
      this.opts.hub.changed();
      return json({ ok: true });
    }
    return url.pathname.startsWith("/api/devices") ? this.own.handle(req, url.pathname, caller, human) : this.manage(req, url, null, human, caller);
  }

  private async fromOutside(
    req: Request,
    server: Server,
    handler: Handler,
    socketIp: string,
    from: string,
    at: At
  ): Promise<Response> {
    const { access, hub, isInstructions } = this.opts;
    // A port that somebody opened to the internet
    if (!isPrivate(socketIp) && !isLoopback(socketIp)) return refuse(403, "Board only answers on private networks.");

    const url = new URL(req.url);
    const host = /^[a-z0-9.:[\]-]+$/i.exec(req.headers.get("host") ?? "")?.[0] ?? url.host;
    const secure = at.secure || req.headers.get("x-forwarded-proto") === "https";
    const boardUrl = `${secure ? "https" : "http"}://${host.toLowerCase()}`;
    // Any name will do for the computer. One that was pointed here to fool a browser has no cookie.
    // A proxy may say another one than the browser did, which is then the board's own
    const refused = rejectCrossSite(req, boardUrl);
    if (refused && rejectCrossSite(req, hub.boardUrl)) return refuse(403, refused);

    const cookieName = `board-${server.port}`;
    if (url.pathname === "/api/access/signin") return this.signIn(req, from, socketIp, cookieName, secure);

    const sent = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
    const cookie = req.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    // A person's key is only good as a cookie, and the others never are
    const who = access.check(sent ?? cookie);
    const allowed = who && (who.kind === "person") === (sent === null) ? who : null;
    if (!allowed) {
      // A right key is let in however many wrong ones came from the same address
      if (sent !== null) {
        const wait = this.keys.wait(from);
        this.keys.missed(from);
        if (wait > 0) return refuse(429, `Too many wrong keys. Try again in ${wait} seconds.`, { "retry-after": String(wait) });
      }
      return this.turnAway(req, url, isInstructions(url.pathname), sent !== null);
    }

    const isNew = access.used(allowed.id, from);
    // Now the rest of the server can tell them apart for certain, by what it goes by anyway
    if (allowed.kind === "person") {
      if (!req.headers.has("sec-fetch-site")) {
        // Browsers leave these out on plain HTTP
        req.headers.set("sec-fetch-site", "same-origin");
        if (req.headers.get("accept")?.includes("text/html")) req.headers.set("sec-fetch-mode", "navigate");
      }
    } else {
      for (const name of ["origin", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest"]) req.headers.delete(name);
      const reading = allowed.kind === "agent" && isInstructions(url.pathname);
      if (!reading && !keyMay(allowed.kind, req.method, url.pathname)) return refuse(403, whyNot(allowed.kind, req.method, url.pathname));
    }

    // All of it comes in first. Somebody could send the rest once their key is gone, and it must not count then
    let passed = await whole(req, url.pathname);
    if (!passed) return refuse(400, "The request ended halfway.");
    if (allowed.kind !== "person") {
      // The address it calls from. When a program on this computer passed it on, the one that says
      const read = await this.asAgent(passed, url.pathname, from && !isLoopback(from) ? from : socketIp);
      if (read instanceof Response) return read;
      passed = read;
    }
    if (!access.isLive(allowed.id)) return this.turnAway(req, url, false, true);

    const visit: Visit = { who: allowed, boardUrl, key: sent };
    const caller = this.own.caller(passed, { ip: "", certain: false, here: false, scoped: at.scope !== undefined, port: server.port ?? 0, who: allowed });
    const res =
      isAccessPath(url.pathname) && allowed.kind === "person" && !at.scope
        ? await (url.pathname.startsWith("/api/devices") ? this.own.handle(passed, url.pathname, caller, true) : this.manage(passed, url, allowed.id, true, caller))
        : url.pathname === "/signin" && allowed.kind === "person"
          ? new Response(null, { status: 302, headers: { location: "/" } })
          : await handler(passed, server, caller, visit);

    // A question can wait a minute for its answer, and the key can be gone by then
    if (!access.isLive(allowed.id)) {
      void res.body?.cancel().catch(() => {});
      // What it has set up since the last time goes too
      this.sweep();
      return this.turnAway(req, url, false, true);
    }
    const out = this.follow(allowed.id, res);
    if (isNew && cookie && allowed.kind === "person") out.headers.append("set-cookie", cookieOf(cookieName, cookie, secure));
    // A shared cache on the way must not keep it for others
    const cache = out.headers.get("cache-control");
    if (cache?.includes("public")) out.headers.set("cache-control", cache.replace("public", "private"));
    return out;
  }

  /** Nothing about the board but how to get in. */
  private turnAway(req: Request, url: URL, instructions: boolean, hadKey: boolean): Response {
    if (req.method === "GET" && req.headers.get("accept")?.includes("text/html")) return signInWithCode();
    const text = { ...headers, "content-type": "text/plain; charset=utf-8" };
    // Some agents' tools only show a page that says it is fine
    if (instructions) return new Response(HOW_TO_GET_IN, { headers: text });
    if (url.pathname.startsWith("/api/") || url.pathname === "/mcp") {
      return refuse(
        401,
        hadKey
          ? "This key doesn't work. It is mistyped or was removed. Ask your human for a new one: board access add <name>."
          : "Board needs a key from this network. Send it as `Authorization: Bearer board_...`. To get one, ask your human to run: board access add <name>."
      );
    }
    return new Response(HOW_TO_GET_IN, { status: 401, headers: text });
  }

  /** The code somebody typed, or why it isn't even looked at. */
  private async readCode(req: Request, from: string, socketIp: string): Promise<string | Response> {
    if (req.method !== "POST") return refuse(405, "Send the code with POST.");
    if (Number(req.headers.get("content-length") ?? Infinity) > MAX_CODE_BODY) return refuse(413, "That is no code.");
    const { code } = ((await req.json().catch(() => null)) ?? {}) as { code?: unknown };
    if (typeof code !== "string") return refuse(400, "Body: `code` is required.");
    // Somebody else at the same address can't keep out who has a link, and only what is short can be guessed.
    // From here on nothing else happens in between, so as many as there are at once, they are counted one by one
    const wait = isFromLink(code) ? 0 : Math.max(this.codes.wait(from), this.connections.wait(socketIp));
    return wait > 0 ? refuse(429, `Too many tries. Wait ${wait} seconds, or use a link.`, { "retry-after": String(wait) }) : code;
  }

  private wrongCode(code: string, from: string, socketIp: string): Response {
    if (!isFromLink(code)) {
      this.codes.missed(from);
      this.connections.missed(socketIp);
    }
    return refuse(401, "That code doesn’t work. It was used already, ran out, or has a typo.");
  }

  private async signIn(req: Request, from: string, socketIp: string, cookieName: string, secure: boolean): Promise<Response> {
    const { access } = this.opts;
    const code = await this.readCode(req, from, socketIp);
    if (code instanceof Response) return code;
    const made = access.redeem(code, deviceName(req.headers.get("user-agent")));
    if (!made) return this.wrongCode(code, from, socketIp);
    this.codes.forget(from);
    access.used(made.id, from);
    this.own.letInFrom(from, made.id);
    const res = json({ ok: true });
    res.headers.set("set-cookie", cookieOf(cookieName, made.key, secure || req.headers.get("origin")?.startsWith("https:") === true));
    return res;
  }

  /** Reading and changing who has access. */
  private async manage(req: Request, url: URL, you: string | null, human: boolean, caller: Caller): Promise<Response> {
    const { access, addresses, hub } = this.opts;
    if (url.pathname === "/api/access" && req.method === "GET") {
      return json({ addresses: addresses(), you, entries: access.list() } satisfies AccessState);
    }
    if (req.method !== "POST") return refuse(404, `No ${req.method} endpoint at ${url.pathname}.`);
    if (!human) return refuse(403, "Only the human can change this, from the board itself or with `board access`.");
    const body = ((await req.json().catch(() => null)) ?? {}) as { name?: unknown; id?: unknown };
    if (url.pathname === "/api/access/invite") {
      // The code goes with the device that made it
      return (await caller.mayChange({ kind: "invite" })) ?? json(access.invite((await caller.device())!.id), 201);
    }
    if (url.pathname === "/api/access/agent") {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name) return refuse(400, "Body: `name` is required.");
      return (await caller.mayChange({ kind: "agent", name })) ?? json(access.add("agent", name), 201);
    }
    if (url.pathname === "/api/access/machine") {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const why = access.whyNotMachine(name) ?? hub.whyNotJoin(name, "");
      if (why) return refuse(400, why);
      return (await caller.mayChange({ kind: "machine", name })) ?? json(access.add("machine", name), 201);
    }
    if (url.pathname === "/api/access/remove") {
      const refused = await caller.mayChange();
      if (refused) return refused;
      if (typeof body.id !== "string" || !access.remove(body.id)) return refuse(404, "That one is already gone.");
      this.own.changes.drop(body.id);
      this.sweep();
      return json({ ok: true });
    }
    return refuse(404, `No POST endpoint at ${url.pathname}.`);
  }

  /** What an agent or a machine sends, without anything that says the human sent it. Or why it is refused. */
  private async asAgent(req: Request, pathname: string, from: string): Promise<Request | Response> {
    const reads =
      req.method === "POST" && (pathname === "/mcp" || /^\/api\/((posts|tasks)(\/[^/]+\/[\w-]+)?|hooks|nodes\/sync)$/.test(pathname));
    if (!reads) return req;
    let body: Record<string, unknown>;
    const text = await req.text();
    const rest = (changed: string) => new Request(req.url, { method: req.method, headers: req.headers, body: changed, signal: req.signal });
    try {
      body = JSON.parse(text);
    } catch {
      return rest(text);
    }
    if (typeof body !== "object" || body === null) return rest(text);

    const { arguments: args } = (body.params ?? {}) as { arguments?: Record<string, unknown> };
    const said = pathname === "/mcp" ? (args ?? {}) : body;
    for (const name of [said.agent, said.author]) {
      const why = typeof name === "string" ? whyNotName(name) : null;
      if (why) return refuse(403, why);
    }
    // The board can call places where being there is the permission, so it must not be sent there from here
    for (const to of [said.url, said.callbackUrl, said.callback_url]) {
      const why = typeof to === "string" ? await whyNotCall(to, this.ownNames()) : null;
      if (why) return refuse(400, why);
    }
    if (pathname === "/mcp") return rest(text);

    if (pathname === "/api/nodes/sync") {
      // Only at the address it calls from, or it could have the board send things to somebody else
      const port = typeof body.relayUrl === "string" && URL.canParse(body.relayUrl) ? new URL(body.relayUrl).port || "80" : null;
      body.relayUrl = port && `http://${from.includes(":") ? `[${from}]` : from}:${port}`;
    } else if ("source" in body) {
      // "human" and "cli" both mean you
      body.source = "http";
    }
    return rest(JSON.stringify(body));
  }

  /** Where the board itself is. */
  private ownNames(): string[] {
    return [this.opts.hub.boardUrl, ...this.opts.addresses()].map((url) => new URL(url).hostname);
  }

  /** A stream goes on for as long as the key does. */
  private follow(id: string, res: Response): Response {
    if (!res.body || !res.headers.get("content-type")?.startsWith("text/event-stream")) return res;
    const inner = res.body.getReader();
    let end = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        end = () => {
          this.unfollow(id, end);
          void inner.cancel().catch(() => {});
          try {
            controller.close();
          } catch {
            // It had ended by itself
          }
        };
        this.streams.set(id, (this.streams.get(id) ?? new Set()).add(end));
      },
      pull: async (controller) => {
        const { done, value } = await inner.read();
        if (done) end();
        else controller.enqueue(value);
      },
      cancel: () => end(),
    });
    return new Response(stream, { headers: res.headers });
  }

  private unfollow(id: string, end: () => void): void {
    const open = this.streams.get(id);
    open?.delete(end);
    if (open?.size === 0) this.streams.delete(id);
  }

  /** Ends what belongs to keys that have been removed: their streams, and what was set up with them. */
  sweep(): void {
    const { access, hub } = this.opts;
    this.swept = access.version();
    for (const [id, open] of this.streams) if (!access.isLive(id)) for (const end of [...open]) end();
    if (hub.db.forgetKeys(access.live())) hub.notifyHooksChanged();
  }

  stop(): void {
    clearInterval(this.timer);
    for (const open of [...this.streams.values()]) for (const end of [...open]) end();
  }
}

/** The same request with all that was sent, or null when that broke off. */
async function whole(req: Request, pathname: string): Promise<Request | null> {
  // One that says it is too big for a picture is refused without reading it
  if (!req.body || (pathname === "/api/images" && saysTooBig(req))) return req;
  const body = await req.blob().catch(() => null);
  return body && new Request(req.url, { method: req.method, headers: req.headers, body, signal: req.signal });
}

const isAccessPath = (pathname: string) => /^\/api\/(access|devices)(\/|$)/.test(pathname);

/** Scripts can't read it, and other sites can't have it sent along. */
const cookieOf = (name: string, key: string, secure: boolean) =>
  `${name}=${key}; Path=/; Max-Age=${COOKIE_SECONDS}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
