import { ALWAYS_KINDS, isAlwaysYes } from "../shared/always";
import { noRoomNote } from "../shared/choices";
import type { Act } from "../shared/devices";
import { validRexBlock } from "../shared/rex";
import { POST_KINDS } from "../shared/kinds";
import { MAX_SEARCH } from "../shared/search";
import { keptName, whyNotBoards } from "../shared/reserved-names";
import { linkTitle, readTask } from "../shared/links";
import { DONE, isOwnTask, isQuestion, isTask, NOT_DONE } from "../shared/tasks";
import { named, oneLine, quoted, words } from "../shared/words";
import type {
  AgentEvent,
  BoardState,
  CreatePostInput,
  CreateReplyInput,
  HookEvent,
  NeedsYouItem,
  Post,
  PostAnswer,
  PostSource,
  QuietHours,
  Reply,
  SeenCard,
  SeenPost,
  T3ActionRequest,
} from "../shared/types";
import { normalizeHookEvents, VALID_HOOK_EVENTS } from "./db";
import { byHuman, taskStatus, type BoardHub } from "./hub";
import { lucideSvg } from "./icons";
import { cleanImage } from "./clean-image";
import { imageId } from "./image-files";
import { MAX_IMAGE_BYTES, saysTooBig, sniffImage } from "./images";
import { readNode } from "./node-payload";
import { formatAnswers, formatDecisions, formatNotices, formatStateSummary, pickedUpByPost, pickedUpByRead, pickedUpByTasks, postHints, quietNote, sawResultsByRead, showsReply } from "./mcp";
import { type Who, whyNotSignal } from "./access";
import { fromPage, type WhoCalls } from "./own-devices";
import type { Peer } from "./peers";
import { notPicked } from "./picks";
import { appQuestion, waitingNow } from "./push";
import { whyNotQuiet } from "./quiet";
import { looksTheSame } from "./same-look";
import type { ScopeContext } from "./scope";
import { BACK_PATH, signInPage } from "./signins";
import { linkTitles, readLinks, type SentLink } from "./links";
import { alreadyThere, closeTask, NOT_YOURS_TO_ADD, ownTask, taskItem, tasksOf, whyNotClose, whyNotReplace } from "./tasks";
import {
  authorInput,
  browserReplyInput,
  hookInput,
  isSeenCard,
  isSeenPost,
  ownTaskInput,
  postInput,
  replyInput,
  taskAgentInput,
  taskInput,
  taskEditInput,
  taskKeyInput,
  validate,
} from "./validate";
import { Turns } from "./turns";
import { validateWebhookUrl } from "./webhook";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function badRequest(error: string): Response {
  return json({ error }, 400);
}

/** To compare a large one takes up to a gigabyte, and each that waits up to 10 MB. A post has 8 at most. */
const pictures = new Turns(1, 16);

/** Browsers send one of these with every write, and agents' tools don't. */
const writtenInBrowser = fromPage;

/** What the board calls one thing you sent, so sending it again after a lost connection changes nothing. */
const SEND_KEY = /^[a-z0-9]{16,40}$/;
const NOT_ANSWERED = "This isn't from a device of the human's, so it counts as an agent's reply and doesn't answer for them.";
const NOT_AS_THEM = "This isn't from a device of the human's, so it was posted as an agent's. Leave `source` out.";
const ONLY_THEY_DISMISS =
  "Only the human can dismiss a question, on the board itself. Reply to it, or close it as yourself if it is yours: POST /api/posts/:id/resolve with your agent name as `author`.";

/** Opening an API URL in a browser isn't an agent reading its answer. */
function fromBrowser(req: Request): boolean {
  return req.headers.has("sec-fetch-site");
}

function shortClient(ua: string | null): string {
  if (!ua) return "";
  if (/curl\//i.test(ua)) return "curl";
  if (/bun\//i.test(ua)) return "bun";
  if (/iphone|ipod/i.test(ua)) return /crios/i.test(ua) ? "iOS Chrome" : "iOS Safari";
  if (/ipad/i.test(ua)) return "iPadOS Safari";
  if (/android/i.test(ua)) return "Android";
  if (/edg\//i.test(ua)) return "Edge";
  if (/firefox\//i.test(ua)) return "Firefox";
  if (/chrome\//i.test(ua)) return "Chrome";
  if (/safari\//i.test(ua)) return "Safari";
  return ua.split(/\s+/)[0]?.slice(0, 24) || "";
}

async function describeCaller(req: Request, peer: () => Promise<Peer | null>): Promise<string> {
  const p = await peer().catch(() => null);
  const host = p?.name || (writtenInBrowser(req) ? "local" : "");
  const client = shortClient(req.headers.get("user-agent"));
  return [host, client].filter(Boolean).join(" · ");
}

/** Whether a web hook is out of reach of whoever calls. An agent with a key has only what it set up itself. */
const isOthers = (hook: { keyId: string | null }, who?: Who) => who?.kind === "agent" && hook.keyId !== who.id;
const OTHERS_HOOK = "Somebody else set up this webhook, so an agent's key can't change or delete it. Use your own agent name, or ask your human.";

/** What an agent sends to add a task, and the board itself to add or change one. */
type TaskBody = { title: string; instructions?: string; links?: SentLink[]; agent: string; repo?: string };
type OwnTaskBody = Partial<Pick<TaskBody, "title" | "instructions" | "links">> & { key?: string };

/** The human's own tasks aren't for an agent with a key, nor for a scoped board, which leaves them out itself. */
const withoutOwn = (state: BoardState): BoardState => ({
  ...state,
  todos: state.todos.filter((p) => !isOwnTask(p)),
  doneTasks: state.doneTasks?.filter((p) => !isOwnTask(p)),
});

/** The name an agent gives itself. "you" is the human, which only a browser on the board can say, and "Board" is Board. */
function agentName(raw: unknown): string | null {
  const name = typeof raw === "string" ? keptName(raw.replace(/\s+/g, " ")) : "";
  return name && name.toLowerCase() !== "you" && !whyNotBoards(name) ? name : null;
}

async function readJson<T>(req: Request): Promise<T | null> {
  try {
    return (await req.json()) as T;
  } catch {
    return null;
  }
}

export async function handleApiRequest(
  req: Request,
  url: URL,
  hub: BoardHub,
  peer: () => Promise<Peer | null>,
  caller: WhoCalls,
  scope?: ScopeContext,
  /** The board as the caller reached it. */
  effectiveBoardUrl = scope ? scope.boardUrl : hub.boardUrl,
  /** Who it is, from a network that needs a key. */
  who?: Who
): Promise<Response | null> {
  const { pathname } = url;
  const effectiveMcpUrl = `${effectiveBoardUrl}/mcp`;
  const isAgent = who?.kind === "agent";
  const mayRead = (post: Post) => (!scope || scope.policy.allowsPost(post)) && !(isAgent && isOwnTask(post));
  const onPage = !scope && writtenInBrowser(req);
  const stateFor = (state: BoardState) => (isAgent ? withoutOwn(state) : onPage ? hub.forPage(state) : state);
  /** Only the human does this. Returns the answer when Board turns it away, since it isn't from a device of theirs. */
  const onlyThem = async (act: Act): Promise<Response | undefined> => (await caller.asHuman(act)).refused;

  if (pathname === "/api/health" && req.method === "GET") {
    return json({
      ok: true,
      host: scope ? scope.policy.name : hub.hubHost,
      ...(scope ? { scope: scope.policy.name } : {}),
      mcpUrl: effectiveMcpUrl,
      // So a machine learns the name its key is for
      ...(who && { key: { kind: who.kind, name: who.name } }),
    });
  }

  if (pathname === "/api/images" && req.method === "POST") {
    if (saysTooBig(req)) return json({ error: "Images can be up to 10 MB." }, 413);
    let bytes: Uint8Array;
    if (req.headers.get("content-type")?.startsWith("multipart/form-data")) {
      // curl -F file=@shot.png
      const form = await req.formData().catch(() => null);
      const file = form ? [...form.values()].find((v) => typeof v !== "string") : undefined;
      if (!file || typeof file === "string") {
        return badRequest("Send the image as the request body, or as a file field in a form.");
      }
      bytes = new Uint8Array(await (file as Blob).arrayBuffer());
    } else {
      bytes = new Uint8Array(await req.arrayBuffer());
    }
    if (bytes.length > MAX_IMAGE_BYTES) return json({ error: "Images can be up to 10 MB." }, 413);
    const info = sniffImage(bytes);
    if (!info) return badRequest("That isn't a PNG, JPEG, GIF or WebP image.");
    const clean = await pictures.take(async () => {
      const cleaned = cleanImage(bytes);
      return cleaned && (await looksTheSame(bytes, cleaned, req.signal)) ? cleaned : false;
    }, req.signal);
    if (clean === null) {
      // Not as JSON, which the app takes for Board's last word. This way it tries again by itself
      return new Response("Too many pictures at once. Try again in a few seconds.", { status: 503, headers: { "retry-after": "5" } });
    }
    if (!clean) {
      return badRequest("That picture is damaged, so what is hidden in it can't be taken out. Take a screenshot of it and send that.");
    }
    // An older app calls it by what was in it before
    const image = hub.db.saveImage(clean, info, scope?.policy.name, imageId(bytes));
    return json({ ...image, url: `${effectiveBoardUrl}/api/images/${image.id}` }, 201);
  }

  const imageMatch = pathname.match(/^\/api\/images\/(img_[a-f0-9]{20})(?:\.(?:png|jpg|gif|webp))?$/);
  if (imageMatch && req.method === "GET") {
    const id = imageMatch[1]!;
    if (scope && !hub.db.isImageInScope(id, scope.policy)) {
      return json({ error: "No such image." }, 404);
    }
    const image = hub.db.getImage(id);
    if (!image) return json({ error: "No such image." }, 404);
    return new Response(image.data as Uint8Array<ArrayBuffer>, {
      headers: {
        "content-type": image.mime,
        // The ID is the picture's hash, so it never changes
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
      },
    });
  }

  const iconMatch = pathname.match(/^\/api\/icons\/([a-z0-9-]{1,64})\.svg$/);
  if (iconMatch && req.method === "GET") {
    const svg = await lucideSvg(iconMatch[1]!);
    if (!svg) return new Response("No such icon", { status: 404 });
    return new Response(svg, {
      headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=604800, immutable" },
    });
  }

  const logoMatch = pathname.match(/^\/api\/logos\/(logo_[a-f0-9]{20})$/);
  if (logoMatch && req.method === "GET" && !scope) {
    const logo = hub.logos.get(logoMatch[1]!);
    if (!logo) return new Response("No such logo", { status: 404 });
    return new Response(logo.bytes as Uint8Array<ArrayBuffer>, {
      headers: {
        "content-type": logo.mime,
        // The ID is its hash, so it never changes
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        // Somebody else drew it. Opened by itself it still can't do anything
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      },
    });
  }

  if (pathname === "/api/state" && req.method === "GET") {
    const repo = url.searchParams.get("repo") || undefined;
    const host = url.searchParams.get("host") || undefined;
    const since = url.searchParams.get("since") || undefined;
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Number(limitParam) : undefined;
    return json({ ...stateFor(hub.getState({ repo, host, limit, since }, scope)), boardUrl: effectiveBoardUrl, mcpUrl: effectiveMcpUrl });
  }

  // What the state holds back. The live one can't say which browser it goes to, and this is asked for with its key
  if (pathname === "/api/previews" && req.method === "GET" && onPage) {
    const { previews, held } = hub.previewsFor(hub.getState().stream, (await caller.device()) !== null);
    return held ? caller.unknown() : json({ previews });
  }

  // The state has only the newest posts; this goes through all of them, a page at a time
  if ((pathname === "/api/posts" || pathname === "/api/search") && req.method === "GET") {
    const q = (name: string) => url.searchParams.get(name)?.trim() || undefined;
    const query = q("q");
    if (!query && pathname === "/api/search") return badRequest("Query param `q` is required, e.g. /api/search?q=webhook+retry");
    if (query && query.length > MAX_SEARCH) return badRequest(`\`q\` can be up to ${MAX_SEARCH} characters.`);
    const cursor = q("cursor");
    if (cursor && !/^[^,]+,[^,]+$/.test(cursor)) return badRequest("`cursor` must be the `next` of an earlier page.");
    const kind = POST_KINDS.find((k) => k === q("kind"));
    if (q("kind") && !kind) return badRequest(`\`kind\` must be one of: ${POST_KINDS.join(", ")}.`);
    const page = hub.posts({ q: query, repo: q("repo"), kind, limit: Number(q("limit")) || undefined, cursor }, scope);
    return json({ ...page, posts: page.posts.filter(mayRead), ...(onPage && hub.previewsFor(page.posts, (await caller.device()) !== null)) });
  }

  // The same plain-text summary MCP agents get from board_read
  if (pathname === "/api/read" && req.method === "GET") {
    const q = (name: string) => url.searchParams.get(name)?.trim() || undefined;
    const opts = {
      repo: q("repo"),
      host: q("rexBlock") ? hub.rexHost(q("host"), await peer(), scope) : q("host"),
      rexBlock: q("rexBlock"),
      since: q("since"),
      for: q("for"),
      limit: Number(q("limit")) || undefined,
      full: q("full") === "true" || q("full") === "1",
      boardUrl: effectiveBoardUrl,
    };
    if (q("decisions") === "true" || q("decisions") === "1") {
      const text = formatDecisions(hub, { ...opts, agent: q("agent") }, scope);
      return new Response(text + "\n", {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    const seen = pickedUpByRead(hub, opts, scope);
    const summary = formatStateSummary(hub, opts, scope);
    if (!fromBrowser(req)) {
      hub.pickedUp(seen);
      sawResultsByRead(hub, opts, scope);
      hub.sawReplies(opts.for, showsReply(summary));
    }
    return new Response(summary + "\n", {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  // Zero-cost polling endpoint for external agents: 204 when nothing is waiting.
  if (pathname === "/api/inbox" && req.method === "GET") {
    const q = (name: string) => url.searchParams.get(name)?.trim() || undefined;
    const target = q("for")?.replace(/^@/, "");
    if (!target) {
      return badRequest("Query param `for` is required, e.g. /api/inbox?for=my-agent");
    }
    const repo = q("repo");
    const rexBlock = q("rexBlock");
    const host = rexBlock ? hub.rexHost(q("host"), await peer(), scope) : q("host");
    const since = q("since");
    const ackParam = q("ack");
    const shouldAck = ackParam !== "false" && ackParam !== "0" && !fromBrowser(req);
    const answered = hub.db.listAnsweredPosts(target, { repo, host, rexBlock, policy: scope?.policy });
    // One that is taken is under way, not waiting
    const handoffs = hub.db
      .listDirected(target, { since, policy: scope?.policy })
      .filter((p) => !p.resolvedAt && p.handoff?.status !== "taken");

    const notices = hub.noticesFor(target, scope);
    const { wait_over: waited, handoff_unclaimed: unclaimed } = notices;

    if (answered.length + handoffs.length + waited.length + unclaimed.length === 0) {
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    if (shouldAck) {
      if (answered.length > 0) hub.pickedUp(answered.map((p) => p.id));
      sawResultsByRead(hub, { for: target, since }, scope);
    }

    const wantsJson =
      q("format") === "json" || (req.headers.get("accept") || "").includes("application/json");
    if (wantsJson) {
      return json({ agent: target, answered, handoffs, ...(waited.length > 0 && { waited }), ...(unclaimed.length > 0 && { unclaimed }) });
    }

    const lines: string[] = [`Board inbox for ${oneLine(target)} (${effectiveBoardUrl}):`];
    if (answered.length > 0) {
      lines.push("", `ANSWERS (${answered.length}):`, ...formatAnswers(answered));
    }
    if (handoffs.length > 0) {
      lines.push("", `HANDOFFS (${handoffs.length}):`);
      for (const p of handoffs) {
        lines.push(`- [${p.state}] ${named(p.agent)} → @${target}: ${words(p.message)} [post:${p.id}]`);
        if (p.details) lines.push(quoted(p.details));
      }
    }
    lines.push(...formatNotices(notices));
    return new Response(lines.join("\n") + "\n", {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  // Filtered per-agent SSE stream with Last-Event-ID resume (used by `board watch --for <agent>`).
  if (pathname === "/api/events/agent" && req.method === "GET") {
    const target = url.searchParams.get("for")?.trim().replace(/^@/, "");
    if (!target) {
      return badRequest("Query param `for` is required, e.g. /api/events/agent?for=my-agent");
    }
    const block = url.searchParams.get("rexBlock");
    if (block !== null && (!validRexBlock(block) || writtenInBrowser(req))) {
      return badRequest("Rex delivery requires a CLI watcher and a full block ID.");
    }
    const host = block ? hub.rexHost(url.searchParams.get("host") ?? undefined, await peer(), scope) : "";
    if (block && scope && !scope.policy.allowsHost(host)) {
      return json({ error: `Host "${host || "(missing)"}" is outside scope "${scope.policy.name}".` }, 403);
    }
    const lastIdRaw = req.headers.get("last-event-id") ?? url.searchParams.get("after");
    const lastId = lastIdRaw !== null && /^\d+$/.test(lastIdRaw.trim()) ? Number(lastIdRaw.trim()) : null;
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let keepalive: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (keepalive) clearInterval(keepalive);
      unsubscribe?.();
      unsubscribe = null;
      req.signal.removeEventListener("abort", cleanup);
    };
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`: connected for=${target}\n\n`));
        if (block) {
          unsubscribe = hub.rex.register({ agent: target, host, rexBlock: block }, (delivery) => {
            if (scope) {
              const post = hub.db.getPost(delivery.postId);
              if (!post || !scope.policy.allowsPost(post)) return;
            }
            controller.enqueue(encoder.encode(`event: rex_delivery\ndata: ${JSON.stringify(delivery)}\n\n`));
          });
        } else {
          const sendAgentEvent = (ev: AgentEvent) => {
            controller.enqueue(
              encoder.encode(`id: ${ev.seq}\nevent: ${ev.event}\ndata: ${JSON.stringify(ev)}\n\n`)
            );
          };
          if (lastId !== null) {
            for (const missed of hub.listAgentEventsSince(target, lastId, scope)) sendAgentEvent(missed);
          }
          const targetLower = target.toLowerCase();
          unsubscribe = hub.subscribe((ev) => {
            if (ev.type !== "agent_event") return;
            const ae = ev.data as AgentEvent;
            if (ae.agent.toLowerCase() !== targetLower) return;
            if (scope && !scope.policy.allowsPost(ae.post)) return;
            sendAgentEvent(ae);
          });
        }
        keepalive = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
          } catch {
            cleanup();
          }
        }, 20_000);
        req.signal.addEventListener("abort", cleanup, { once: true });
        if (req.signal.aborted) cleanup();
      },
      cancel: cleanup,
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }

  // What the human always says yes to. Only they can hand it over, from the primary board.
  if (pathname === "/api/always-yes" && req.method === "POST") {
    if (scope || !writtenInBrowser(req)) {
      return json({ error: "Only the human can change this, from the board itself." }, 403);
    }
    const body = await readJson<Record<string, unknown>>(req);
    const repo = typeof body?.repo === "string" ? body.repo.trim() : "";
    const kind = ALWAYS_KINDS.find((k) => k === body?.kind);
    if (!repo || !kind || typeof body?.on !== "boolean") {
      return badRequest(`Body: \`repo\`, \`kind\` (${ALWAYS_KINDS.join(" or ")}) and \`on\` are required.`);
    }
    const turnOn = () => hub.setAlwaysYes(repo, kind, true);
    // Only the human's phone turns it on, and any device of theirs turns it off
    const refused = await (body.on ? caller.mayChange({ kind: "always-yes", repo, act: kind }, turnOn) : caller.mayChange());
    if (refused) return refused;
    if (!body.on) hub.setAlwaysYes(repo, kind, false);
    return json({ alwaysYes: hub.db.listAlwaysYes() });
  }

  if (pathname === "/api/settings" && req.method === "POST") {
    if (scope || !writtenInBrowser(req)) {
      return json({ error: "Only the human can change this, from the board itself." }, 403);
    }
    const body = await readJson<Record<string, unknown>>(req);
    const refused = await caller.mayChange();
    if (refused) return refused;
    const { agentsWake, whenBusy, quietHours, linkPreviews } = body ?? {};
    if (linkPreviews !== undefined && typeof linkPreviews !== "boolean") {
      return badRequest("Body: `linkPreviews` must be true or false.");
    }
    if (whenBusy === undefined && quietHours === undefined && linkPreviews === undefined && typeof agentsWake !== "boolean") {
      return badRequest("Body: `agentsWake` must be true or false.");
    }
    if (quietHours !== undefined) {
      const problem = whyNotQuiet(quietHours);
      if (problem) return badRequest(problem);
      hub.setQuietHours(quietHours as QuietHours);
    }
    if (whenBusy !== undefined) {
      if (whenBusy !== "wait" && whenBusy !== "now") return badRequest("Body: `whenBusy` must be wait or now.");
      hub.setWhenBusy(whenBusy);
    }
    if (typeof agentsWake === "boolean") hub.setAgentsWake(agentsWake);
    if (linkPreviews !== undefined) hub.setLinkPreviews(linkPreviews);
    return json(hub.settings());
  }

  // Outbound agent webhooks (Standard Webhooks signing, e.g. Grok Bot routines)
  if (pathname === "/api/hooks" || pathname.startsWith("/api/hooks/")) {
    if (scope) {
      return json({ error: "Webhooks are not available on scoped listeners." }, 403);
    }
  }
  if (pathname === "/api/hooks" && req.method === "GET") {
    return json({ hooks: hub.db.listAgentHooks() });
  }

  if (pathname === "/api/hooks" && req.method === "POST") {
    const body = await readJson<Record<string, unknown>>(req);
    const checked = validate(body, hookInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    const agent = String(checked.value.agent).trim().replace(/^@/, "");
    if (!agent) return badRequest("Body: `agent` is required.");
    const rawUrl = String(checked.value.url);
    const urlCheck = validateWebhookUrl(rawUrl);
    if (!urlCheck.ok) return badRequest(`Body: ${urlCheck.error}`);

    let events: HookEvent[] | undefined;
    if (checked.value.events !== undefined) {
      const rawEvents = checked.value.events as string[];
      const allowed = new Set<string>(VALID_HOOK_EVENTS);
      const invalid = rawEvents.find((e) => !allowed.has(e));
      if (invalid) {
        return badRequest(`Body: unknown hook event "${invalid}". Allowed: ${VALID_HOOK_EVENTS.join(", ")}.`);
      }
      events = normalizeHookEvents(rawEvents);
    }

    const clearSecret =
      body !== null &&
      Object.hasOwn(body, "secret") &&
      (body.secret === null || (typeof body.secret === "string" && body.secret.trim() === ""));
    const secret = clearSecret ? null : (checked.value.secret as string | undefined);
    const before = hub.db.getAgentHook(agent);
    if (before && isOthers(before, who)) return json({ error: OTHERS_HOOK }, 409);
    const saved = hub.db.upsertAgentHook({ agent, url: urlCheck.url, secret, events, keyId: who?.id });
    hub.notifyHooksChanged();
    return json(saved, before ? 200 : 201);
  }

  const hookTestMatch = pathname.match(/^\/api\/hooks\/([^/]+)\/test$/);
  if (hookTestMatch && req.method === "POST") {
    const agent = decodeURIComponent(hookTestMatch[1]!);
    if (!hub.db.getAgentHook(agent)) return json({ error: `No webhook registered for "${agent}".` }, 404);
    const res = await hub.testAgentHook(agent);
    return json(
      { ok: res.ok, status: res.status, ...(res.error ? { error: res.error } : {}) },
      res.ok ? 200 : 502
    );
  }

  const hookMatch = pathname.match(/^\/api\/hooks\/([^/]+)$/);
  if (hookMatch && req.method === "DELETE") {
    const agent = decodeURIComponent(hookMatch[1]!);
    const hook = hub.db.getAgentHook(agent);
    if (!hook) return json({ error: `No webhook registered for "${agent}".` }, 404);
    if (isOthers(hook, who)) return json({ error: OTHERS_HOOK }, 409);
    hub.db.deleteAgentHook(agent);
    hub.notifyHooksChanged();
    return json({ ok: true });
  }

  if (pathname === "/api/events" && req.method === "GET") {
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let keepalive: ReturnType<typeof setInterval> | null = null;

    const stream = new ReadableStream({
      start(controller) {
        const send = (event: string, data: unknown) => {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        };

        // Initial snapshot immediately on connect
        send("state", stateFor(hub.getState(undefined, scope)));

        unsubscribe = hub.subscribe((ev) => {
          if (ev.type === "state") {
            send("state", scope ? hub.getState(undefined, scope) : stateFor(ev.data as BoardState));
          } else if (ev.type === "needs_you") {
            const item = ev.data as NeedsYouItem;
            if (!scope) send(ev.type, item);
            else if (scope.policy.allowsNeedsYouItem(item, (id) => hub.db.getPost(id))) {
              send(ev.type, { ...item, seen: undefined });
            }
          } else if (ev.type === "quiet_over") {
            if (!scope) send(ev.type, ev.data);
          } else if (ev.type === "post") {
            if (mayRead(ev.data as Post)) send(ev.type, ev.data);
          } else if (ev.type === "reply") {
            const parent = hub.db.getPost((ev.data as Reply).postId);
            if (parent && mayRead(parent)) send(ev.type, ev.data);
          } else if (ev.type === "t3_sync") {
            const info = ev.data as { host: string };
            if (!scope || scope.policy.allowsHost(info.host)) send(ev.type, ev.data);
          }
        });

        keepalive = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
          } catch {
            if (keepalive) clearInterval(keepalive);
          }
        }, 20_000);
      },
      cancel() {
        if (keepalive) clearInterval(keepalive);
        if (unsubscribe) unsubscribe();
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }

  /** Posts it, and says what its agent should know. Or answers why it can't be posted. */
  const addPost = async (
    rawPost: CreatePostInput
  ): Promise<Response | { post: Post; more: { hints?: string[]; answers?: PostAnswer[] } }> => {
    // Scoped listeners never grant human/browser authority
    const human = !scope && writtenInBrowser(req);
    if (scope && (rawPost.source === "human" || rawPost.source === "cli")) {
      return json({ error: "Human posts are only accepted on the primary board." }, 403);
    }
    if (!human && isOwnTask({ state: rawPost.state ?? "note", agent: rawPost.agent ?? "" })) {
      return json({ error: NOT_YOURS_TO_ADD }, 403);
    }
    const theirs = human || rawPost.source === "human" ? await caller.asHuman("post") : undefined;
    if (human && theirs?.refused) return theirs.refused;
    // Without a device of theirs it is posted as anybody's
    if (theirs?.refused) rawPost = { ...rawPost, source: "http" };
    const { input, inferredThreadId, scopeError } = hub.normalizePostWithMeta(
      rawPost,
      // A phone's browser isn't where the work is
      human ? null : await peer(),
      scope,
      who?.id
    );
    if (scopeError) return json({ error: scopeError }, 403);
    if (scope) {
      const scopeErr = scope.policy.validatePostInput(input);
      if (scopeErr) return json({ error: scopeErr }, 403);
      if (!input.host) input.host = scope.policy.name;
      input.scope = scope.policy.name;
    }
    const problem = hub.db.checkPost(input, scope?.policy);
    if (problem) return badRequest(`Body: ${problem}`);
    const notTheirs = whyNotReplace(hub, input, who);
    if (notTheirs) return json({ error: notTheirs }, 403);
    // Posting marks earlier answers as seen, so hand them over first
    const answered = hub.db.listAnsweredPosts(input.agent!, {
      repo: input.repo,
      host: input.host,
      threadId: input.threadId,
      rexBlock: input.rexBlock,
      policy: scope?.policy,
    });
    const { post, wake } = hub.createPostFor({ ...input, source: input.source || "http" }, { scope, byHuman: human, keyId: who?.id, device: theirs?.refused ? undefined : theirs?.device });
    if (human) return { post, more: {} };
    const hints = postHints(hub, post, "threadId", { inferredThreadId, scope });
    const quiet = quietNote(hub, post);
    if (quiet) hints.unshift(quiet);
    if (theirs?.refused) hints.unshift(NOT_AS_THEM);
    if (wake) hints.unshift(wake);
    const noRoom = noRoomNote(input.choices, post);
    if (noRoom) hints.unshift(noRoom);
    if (post.replies.some(isAlwaysYes)) {
      hints.unshift("Already answered: the human always says yes to this kind of question here. See `replies`.");
    }
    for (const o of hub.findTouchOverlaps(
      post.repo,
      post.touches,
      { postId: post.id, threadId: post.threadId },
      scope
    )) {
      hints.push(`Another agent is changing the same things: ${o}. Check with them before you push.`);
    }
    const more = hints.length > 0 ? { hints } : {};
    if (answered.length === 0) return { post, more };
    hub.pickedUp(pickedUpByPost(answered, post));
    hub.sawReplies(post.agent, (r) => answered.some((p) => p.id === r.postId));
    const answers: PostAnswer[] = answered.map((p) => {
      const inFlight = hub.inFlightReplyIds(p.id);
      return {
        postId: p.id,
        question: p.message,
        replies: p.replies
          .filter((r) => r.author.toLowerCase() !== p.agent.toLowerCase() && !inFlight.has(r.id))
          .map((r) => ({ author: r.author, source: r.source, message: r.message, ...(r.unknownDevice && { unknownDevice: true as const }) })),
        ...(p.dismissed && !inFlight.size && { dismissed: true as const }),
        meaning: taskStatus(p).join(" ") || undefined,
      };
    });
    return { post, more: { ...more, answers } };
  };

  if (pathname === "/api/posts" && req.method === "POST") {
    const checked = validate(await readJson(req), postInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    const res = await addPost(checked.value as unknown as CreatePostInput);
    return res instanceof Response ? res : json({ ...res.post, ...res.more }, 201);
  }

  // The human's task list. Agents have only what they left there themselves
  if (pathname === "/api/tasks" && req.method === "GET") {
    const agent = agentName(url.searchParams.get("agent"));
    if (!agent) return badRequest("Query param `agent` must be your agent name, e.g. /api/tasks?agent=ops-agent");
    const tasks = tasksOf(hub, { agent, who, scope }, url.searchParams.get("repo") || undefined);
    const seen = fromBrowser(req) ? [] : pickedUpByTasks(hub, agent, tasks, scope);
    const items = tasks.map(taskItem);
    hub.pickedUp(seen);
    if (!fromBrowser(req)) hub.sawReplies(agent, (r) => tasks.some((p) => p.id === r.postId));
    return json({ tasks: items });
  }

  if (pathname === "/api/tasks" && req.method === "POST") {
    const body = await readJson<Record<string, unknown>>(req);
    if (!scope && writtenInBrowser(req)) {
      const checked = validate(body, ownTaskInput, "Body");
      if (!checked.ok) return badRequest(checked.error);
      const { title, instructions, key, ...sent } = checked.value as OwnTaskBody & { title: string };
      const named = key && SEND_KEY.test(key) ? key : undefined;
      const there = named && hub.db.getPost(`post_${named}`);
      if (there) return json(taskItem(there));
      // It got here before, and was deleted since
      if (named && hub.db.hasT3Send(named)) return json({ ok: true });
      const typed = readTask(title);
      const read = readLinks(hub.db, [...typed.links, ...(sent.links ?? [])], { isHuman: true });
      if ("error" in read) return badRequest(`Body: ${read.error}`);
      const { device, refused } = await caller.asHuman("task");
      if (refused) return refused;
      // The same tap can have come in twice at once
      if (named && hub.db.getPost(`post_${named}`)) return json(taskItem(hub.db.getPost(`post_${named}`)!));
      const message = typed.title ?? linkTitle(linkTitles(hub.db)({ agent: "you", state: "todo", links: read.links }).links[0]!);
      const post = hub.createPost(
        { id: named && `post_${named}`, agent: "you", source: "human", state: "todo", message, details: instructions, links: read.links },
        { byHuman: true, device }
      );
      if (named) hub.db.recordT3Send({ key: named, card: post.id, message: title });
      return json(taskItem(post), 201);
    }
    const checked = validate(body, taskInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    const { title: said, instructions, links, ...rest } = checked.value as TaskBody;
    const title = said.replace(/\s+/g, " ");
    const read = readLinks(hub.db, links, { policy: scope?.policy });
    if ("error" in read) return badRequest(`Body: ${read.error}`);
    const there = alreadyThere(hub, { agent: rest.agent, who, scope }, title, rest.repo);
    if (there) return json({ ...taskItem(there), hints: ["This was on their list already, so it wasn't added again."] });
    const res = await addPost({ ...rest, message: title, details: instructions, links: read.links, state: "todo" });
    return res instanceof Response ? res : json({ ...taskItem(res.post), ...res.more }, 201);
  }

  const doneMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/done$/);
  const withdrawMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/withdraw$/);
  const closeMatch = doneMatch ?? withdrawMatch;
  if (closeMatch && req.method === "POST") {
    const checked = validate(await readJson(req), taskAgentInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    const agent = agentName(checked.value.agent);
    if (!agent) return badRequest("Body: `agent` must be your agent name.");
    const by = { agent, who, scope };
    const found = ownTask(hub, by, decodeURIComponent(closeMatch[1]!));
    if ("error" in found) return json({ error: found.error }, found.status);
    return json(taskItem(closeTask(hub, found.post, doneMatch ? "done" : "withdraw", by, "http")));
  }

  const reopenMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/reopen$/);
  const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
  if ((reopenMatch && req.method === "POST") || (taskMatch && (req.method === "PATCH" || req.method === "DELETE"))) {
    if (scope || !writtenInBrowser(req)) {
      return json({ error: "Only the human can change their list, on the board itself." }, 403);
    }
    const body = await readJson<Record<string, unknown>>(req);
    const checked = validate(body, req.method === "PATCH" ? taskEditInput : taskKeyInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    const { key, title, instructions, links } = checked.value as OwnTaskBody;
    if (!key || !SEND_KEY.test(key)) return badRequest("Body: `key` is required.");
    const postId = decodeURIComponent((reopenMatch ?? taskMatch)![1]!);
    const { device, refused } = await caller.asHuman("task");
    if (refused) return refused;
    // Sent before, by a phone that never heard back
    if (hub.db.hasT3Send(key) || hub.db.hasReply(`rep_${key}`)) return json({ ok: true });
    const post = hub.db.getPost(postId);
    if (!post || !isTask(post)) return json({ error: "This task is gone." }, 404);
    if (reopenMatch) {
      if (post.resolvedAt) {
        hub.createReply({ postId, id: `rep_${key}`, message: NOT_DONE, author: "you", source: "human", reopen: true, device }, true);
      }
      return json({ ok: true });
    }
    if (!isOwnTask(post)) return json({ error: "An agent left this task, so only it can change it. You can check it off." }, 409);
    if (req.method === "DELETE") hub.deleteTask(postId, key);
    else {
      const read = readLinks(hub.db, links, { isHuman: true });
      if ("error" in read) return badRequest(`Body: ${read.error}`);
      // Emptied is a change too
      const notes = body?.instructions === "" ? "" : instructions;
      hub.editTask(postId, { title, instructions: notes, links: links && read.links }, key);
    }
    return json({ ok: true });
  }

  if (pathname === "/api/decisions" && req.method === "GET") {
    const q = (k: string) => url.searchParams.get(k) || undefined;
    return json({
      decisions: hub.db.listDecisions({
        repo: q("repo"),
        agent: q("agent"),
        since: q("since"),
        limit: Number(q("limit")) || undefined,
        policy: scope?.policy,
      }),
    });
  }

  const singlePostMatch = pathname.match(/^\/api\/posts\/([^/]+)$/);
  if (singlePostMatch && req.method === "GET") {
    const postId = decodeURIComponent(singlePostMatch[1]!);
    if (scope || isAgent) {
      const existing = hub.db.getPost(postId);
      if (!existing || !mayRead(existing)) return json({ error: "Post not found" }, 404);
    }
    const waitParam = url.searchParams.get("wait");
    const afterParam = url.searchParams.get("after");
    const waitSec = waitParam ? Number(waitParam) : 0;
    const afterCount = afterParam !== null ? Number(afterParam) : undefined;
    const before = hub.db.getPost(postId)?.replies.length ?? 0;
    const post =
      waitSec > 0
        ? await hub.waitForReply(postId, waitSec, afterCount, req.signal)
        : hub.db.getPost(postId);
    if (!post || !mayRead(post)) return json({ error: "Post not found" }, 404);
    const browser = fromBrowser(req);
    const inFlight = !browser ? hub.inFlightReplyIds(postId) : null;
    const delivering = Boolean(inFlight?.size);
    if (!browser && !req.signal.aborted) hub.pickedUp([postId]);
    if (!browser && !req.signal.aborted && waitSec > 0) hub.sawWhileWaiting(post, Math.min(before, afterCount ?? before));
    if (delivering) {
      const there = { ...post, dismissed: undefined, replies: post.replies.filter((r) => !inFlight!.has(r.id)) };
      return json({ ...there, meaning: notPicked(there)[0], delivering: true });
    }
    return json(post);
  }

  const replyMatch = pathname.match(/^\/api\/posts\/([^/]+)\/replies$/);
  if (replyMatch && req.method === "POST") {
    const postId = decodeURIComponent(replyMatch[1]!);
    const body = await readJson<Record<string, unknown>>(req);
    const onBoard = !scope && writtenInBrowser(req);
    const checked = validate(body, onBoard ? browserReplyInput : replyInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    const { key, seen, ...reply } = checked.value as unknown as Omit<CreateReplyInput, "postId"> & {
      key?: string;
      seen?: Partial<SeenPost>;
    };
    if (seen && !isSeenPost(seen)) return badRequest("Body: `seen` must have `replies` and `open`.");
    if (scope) {
      if (reply.source === "human" || reply.source === "cli") {
        return json({ error: "Human replies are only accepted on the primary board." }, 403);
      }
      const existing = hub.db.getPost(postId);
      if (!existing || !scope.policy.allowsPost(existing)) return json({ error: "Post not found" }, 404);
    }
    if (!onBoard) {
      const existing = hub.db.getPost(postId);
      if (!existing || isOwnTask(existing)) return json({ error: "Post not found" }, 404);
      const notTheirs = whyNotBoards(reply.author ?? "");
      if (notTheirs) return json({ error: notTheirs }, 403);
      // It is written there, but only its own agent and the human can close it
      if (reply.resolve && whyNotClose(hub, existing, reply.author, who)) reply.resolve = false;
    }
    const via = await describeCaller(req, peer);
    const asThem = onBoard || reply.source === "human" || reply.source === "cli";
    const theirs = asThem ? await caller.asHuman("answer") : undefined;
    if (onBoard && theirs?.refused) return theirs.refused;
    // Without a device of theirs it is written as anybody's, and the question stays open
    if (theirs?.refused) {
      reply.source = "http";
      reply.resolve &&= hub.db.getPost(postId)?.agent.toLowerCase() === reply.author?.trim().toLowerCase();
    }
    const id = key && SEND_KEY.test(key) ? `rep_${key}` : undefined;
    if (id && hub.db.hasReply(id)) return json(hub.db.getPost(postId));
    const post = hub.db.getPost(postId);
    const checksOff = onBoard && reply.resolve && reply.message === DONE && post !== null && isTask(post);
    // On another device too, which comes to the same
    if (checksOff && post.resolvedAt && post.replies.at(-1)?.message === DONE) return json(post);
    // What you wrote on a task since doesn't undo that you did it. Putting it back does
    const putBack = checksOff && post.replies.some((r) => byHuman(r) && r.message === NOT_DONE && !seen?.replies?.includes(r.id));
    // Nothing else can happen between this and storing the reply
    const late = seen && hub.lateForPost(postId, checksOff && !putBack ? { ...seen, replies: post.replies.map((r) => r.id) } : seen);
    if (late) return json({ error: late }, 409);
    const result = hub.createReply(
      {
        postId,
        id,
        message: reply.message,
        author: reply.author,
        source: reply.source || "http",
        resolve: reply.resolve,
        device: theirs?.refused ? undefined : theirs?.device,
      },
      // Agents can write as anyone; only what was typed on the primary board speaks for the human in T3
      onBoard,
      via,
      scope
    );
    if (!result) return json({ error: "Post not found" }, 404);
    // An agent is told in words, and the page has its own
    const hints = [theirs?.refused && NOT_ANSWERED, result.wake].filter(Boolean);
    const wakes = onBoard ? result.unheard && { unreachable: true } : hints.length > 0 && { hints };
    return json({ ...result.post, ...wakes }, 201);
  }

  const dismissMatch = pathname.match(/^\/api\/posts\/([^/]+)\/dismiss$/);
  if (dismissMatch && req.method === "POST") {
    if (scope || !writtenInBrowser(req)) return json({ error: ONLY_THEY_DISMISS }, 403);
    const postId = decodeURIComponent(dismissMatch[1]!);
    const { key, seen } = (await readJson<{ key?: unknown; seen?: Partial<SeenPost> }>(req)) ?? {};
    if (seen && !isSeenPost(seen)) return badRequest("Body: `seen` must have `replies` and `open`.");
    const id = typeof key === "string" && SEND_KEY.test(key) ? `rep_${key}` : undefined;
    const { device, refused } = await caller.asHuman("dismiss");
    if (refused) return refused;
    const post = hub.db.getPost(postId);
    if (!post) return json({ error: "Post not found" }, 404);
    if (!isQuestion(post)) return json({ error: "Only a question can be dismissed." }, 409);
    // Closed is what they wanted. What they answered from another device in the meantime still stands, and they should know
    const late = !post.dismissed && seen && hub.lateForPost(postId, { ...seen, open: false });
    if (late) return json({ error: late }, 409);
    return json(hub.dismissPost(postId, id, device));
  }

  const arrivedMatch = pathname.match(/^\/api\/sent\/([a-z0-9]+)$/);
  if (arrivedMatch && req.method === "GET" && !scope) return json({ sent: await hub.arrived(arrivedMatch[1]!) });

  const resolveMatch = pathname.match(/^\/api\/posts\/([^/]+)\/resolve$/);
  if (resolveMatch && req.method === "POST") {
    const postId = decodeURIComponent(resolveMatch[1]!);
    if (scope) {
      const existing = hub.db.getPost(postId);
      if (!existing || !scope.policy.allowsPost(existing)) return json({ error: "Post not found" }, 404);
    }
    const browser = !scope && writtenInBrowser(req);
    const body = await readJson<{ author?: unknown }>(req);
    const theirs = browser ? await caller.asHuman("dismiss") : undefined;
    if (theirs?.refused) return theirs.refused;
    const author = browser ? "you" : agentName(body?.author);
    if (!browser) {
      const existing = hub.db.getPost(postId);
      if (!existing || isOwnTask(existing)) return json({ error: "Post not found" }, 404);
      const why = whyNotClose(hub, existing, author, who);
      if (why) return json({ error: why }, 403);
    }
    // A board left open since before it could dismiss them closes questions this way
    const dismissed = browser && hub.dismissPost(postId, undefined, theirs?.device);
    if (dismissed) return json(dismissed);
    const closed = hub.resolvePostFor(postId, author, scope);
    if (!closed) return json({ error: "Post not found" }, 404);
    return json({ ...closed.post, ...(closed.wake && !browser && { hints: [closed.wake] }) });
  }

  const wakeMatch = pathname.match(/^\/api\/posts\/([^/]+)\/wake-me$/);
  if (wakeMatch && (req.method === "POST" || req.method === "DELETE")) {
    const checked = validate(await readJson(req), authorInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    const author = agentName(checked.value.author);
    if (!author) return badRequest("Body: `author` must be your agent name.");
    const post = hub.db.getPost(decodeURIComponent(wakeMatch[1]!));
    if (!post || isOwnTask(post) || (scope && !scope.policy.allowsPost(post))) return json({ error: "Post not found" }, 404);
    if (req.method === "DELETE") {
      hub.dontWakeWhenOver(post, author, scope);
      return json({ waiting: false });
    }
    const { ok, waiting, text } = hub.wakeWhenOver(post, author, scope);
    return ok ? json({ waiting, message: text }) : json({ error: text }, 409);
  }

  const takeMatch = pathname.match(/^\/api\/posts\/([^/]+)\/take$/);
  if (takeMatch && req.method === "POST") {
    const postId = decodeURIComponent(takeMatch[1]!);
    const checked = validate(await readJson(req), authorInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    const author = agentName(checked.value.author);
    if (!author) return badRequest("Body: `author` must be your agent name.");
    const existing = hub.db.getPost(postId);
    if (!existing || (scope && !scope.policy.allowsPost(existing))) return json({ error: "Post not found" }, 404);
    const res = hub.takeHandoff(postId, author);
    if (!res) return json({ error: "This post is not a handoff, so there is nothing to take." }, 409);
    const { status, by } = res.post.handoff!;
    // Asking again for one you have is fine
    if (!res.won && !(status === "taken" && by?.toLowerCase() === author.toLowerCase())) {
      return json({ error: `Leave this one: it is already ${status}${by ? ` by ${by}` : ""}.`, post: res.post }, 409);
    }
    return json(res.post);
  }

  const todoMatch = pathname.match(/^\/api\/posts\/([^/]+)\/todo$/);
  if (todoMatch && req.method === "POST") {
    const postId = decodeURIComponent(todoMatch[1]!);
    if (scope) {
      const existing = hub.db.getPost(postId);
      if (!existing || !scope.policy.allowsPost(existing)) return json({ error: "Post not found" }, 404);
    }
    const refused = await onlyThem("later");
    if (refused) return refused;
    const post = hub.deferToTodo(postId);
    if (!post) return json({ error: "Post not found" }, 404);
    return json(post);
  }

  const dismissItemMatch = pathname.match(/^\/api\/items\/([^/]+)\/dismiss$/);
  if (dismissItemMatch && req.method === "POST") {
    if (scope) {
      return json({ error: "Dismissing items is only available on the primary board." }, 403);
    }
    const refused = await onlyThem("card");
    if (refused) return refused;
    hub.dismissItem(decodeURIComponent(dismissItemMatch[1]!));
    return json({ ok: true });
  }

  const ackMatch = pathname.match(/^\/api\/posts\/([^/]+)\/delivery-ack$/);
  if (ackMatch && req.method === "POST") {
    const postId = decodeURIComponent(ackMatch[1]!);
    if (scope) {
      const existing = hub.db.getPost(postId);
      if (!existing || !scope.policy.allowsPost(existing)) return json({ error: "Post not found" }, 404);
    }
    const body = await readJson<Record<string, unknown>>(req);
    if (
      writtenInBrowser(req) ||
      typeof body?.replyId !== "string" ||
      typeof body.claim !== "string" ||
      typeof body.ok !== "boolean"
    ) {
      return badRequest("Expected a watcher acknowledgement with replyId, claim and ok.");
    }
    const accepted = hub.rex.acknowledge(postId, body.replyId, body.claim, body.ok);
    return accepted ? json({ ok: true }) : json({ error: "No matching Rex delivery." }, 409);
  }

  const nudgeMatch = pathname.match(/^\/api\/posts\/([^/]+)\/nudge$/);
  if (nudgeMatch && req.method === "POST") {
    const postId = decodeURIComponent(nudgeMatch[1]!);
    if (scope) {
      const existing = hub.db.getPost(postId);
      if (!existing || !scope.policy.allowsPost(existing)) return json({ error: "Post not found" }, 404);
      if (existing.state === "todo") return json({ error: "Replies to tasks are sent from the primary board." }, 403);
    }
    const refused = await onlyThem("nudge");
    if (refused) return refused;
    const { status, ...result } = await hub.nudge(postId);
    return json(result, status);
  }

  if (pathname.startsWith("/api/push")) {
    if (scope) {
      return json({ error: "Push subscriptions are not available on scoped listeners." }, 403);
    }
    if (hub.push) {
      if (pathname === "/api/push" && req.method === "GET") {
        const { reachesApp, relayAddress } = hub.push;
        // An app from before there was `relay` only looks at `app`
        return json({ publicKey: await hub.push.publicKey(), app: reachesApp, ...(relayAddress && { relay: relayAddress }) });
      }
      if (pathname === "/api/push/waiting" && req.method === "GET") {
        const { needsYou } = hub.getState();
        // For the widget, which shows them with their answers
        return json({ ...waitingNow(needsYou), questions: needsYou.map((item) => appQuestion(item)) });
      }
      const body = await readJson<Record<string, unknown>>(req);
      const endpoint = typeof body?.endpoint === "string" ? body.endpoint : "";
      if (pathname === "/api/push/subscription" && req.method === "POST") {
        // On somebody else's tailnet the same name is another device
        const at = caller.certain ? await peer() : null;
        const error = hub.push.subscribe(body, at?.elsewhere ? null : at?.name, who?.id, (await caller.device())?.id);
        return error ? badRequest(error) : json({ ok: true }, 201);
      }
      if (pathname === "/api/push/subscription" && req.method === "DELETE") {
        hub.push.unsubscribe(endpoint);
        return json({ ok: true });
      }
      if (pathname === "/api/push/test" && req.method === "POST") {
        const error = await hub.push.test(endpoint);
        return error ? json({ error }, 409) : json({ ok: true });
      }
    }
  }

  if (pathname === "/api/t3/confirm" && req.method === "POST") {
    const body = await readJson<{ ticket?: unknown; is?: unknown }>(req);
    return json({ ok: hub.signIns.confirm(body?.ticket, body?.is, scope) });
  }

  if (pathname.startsWith("/api/t3/signin")) {
    if (scope) return json({ error: "Letting Board into T3 is only possible on the primary board." }, 403);
    // From the page, which then opens what it gets
    if (pathname === "/api/t3/signin" && req.method === "POST") {
      if (!writtenInBrowser(req)) return json({ error: "Only the human can change this, from the board itself." }, 403);
      const sent = (await readJson<{ host?: unknown }>(req))?.host;
      const host = typeof sent === "string" && sent.trim() ? sent.trim() : hub.hubHost;
      const refused = await caller.mayChange({ kind: "t3", host });
      if (refused) return refused;
      const { url: there, error } = await hub.signIns.start(host);
      return there ? json({ url: there }) : json({ error }, 409);
    }
    // The human opens these two themselves, and T3 sends them back to the second
    if ((pathname === "/api/t3/signin" || pathname === BACK_PATH) && req.method === "GET") {
      if (!fromBrowser(req) || req.headers.get("sec-fetch-mode") !== "navigate") {
        return json({ error: `Only the human can do this, by opening it in their browser at ${hub.boardUrl}.` }, 403);
      }
      const page = (title: string, text: string, status?: number) => signInPage(title, text, hub.boardUrl, status);
      if (pathname === "/api/t3/signin") {
        if (!(await caller.isEnough())) return page("Start this in Board", "Open Settings on Board, then Computers, and pick Allow there.", 403);
        const { url: there, error } = await hub.signIns.start(url.searchParams.get("host")?.trim() || hub.hubHost);
        if (!there) return page("That didn't work", error!, 502);
        return new Response(null, { status: 302, headers: { location: there, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
      }
      const { ok, error, host, partly } = await hub.signIns.finish(url.searchParams);
      if (!ok) return page("Not allowed", error ?? "T3 didn't answer. Start again from Settings.", 400);
      if (partly) return page(`Partly allowed on ${host}`, "You picked less than Full access, so your answers still wait for agents that have it. To change that, allow it again from Settings.");
      const then = hub.whenBusy() === "now" ? "Your answers now go to busy agents there right away." : "To use it, pick “Tell it right away” in Settings.";
      return page(`Allowed on ${host}`, then);
    }
    if (pathname === "/api/t3/signin/remove" && req.method === "POST") {
      if (!writtenInBrowser(req)) return json({ error: "Only the human can change this, from the board itself." }, 403);
      const refused = await caller.mayChange();
      if (refused) return refused;
      const host = (await readJson<{ host?: unknown }>(req))?.host;
      if (typeof host !== "string" || !host) return badRequest("Body: `host` is required.");
      const { ok, error } = await hub.signIns.remove(host);
      return ok ? json({ ok }) : json({ error }, 409);
    }
  }

  if (pathname === "/api/nodes/sync" && req.method === "POST") {
    const said = readNode(await readJson(req));
    if (!said) return badRequest("`host` is required.");
    const { signIn, ...node } = said;
    if (scope) {
      if (!scope.policy.allowsHost(node.host)) {
        return json({ error: `Host "${node.host}" is outside scope "${scope.policy.name}".` }, 403);
      }
      const relayErr = scope.policy.validateRelayUrl(node.relayUrl);
      if (relayErr) return json({ error: relayErr }, 403);
    }
    if (who) {
      const why = node.host !== who.name ? `This key is for a machine called ${who.name}, not ${node.host}.` : hub.whyNotJoin(node.host, who.id);
      if (why) return json({ error: why }, 409);
    }
    // Letting Board further into T3 is only for the primary board
    hub.syncT3Node({ ...node, ...(signIn && !scope && { signIn }) }, who?.id);
    return json({ ok: true });
  }

  if (pathname === "/api/t3/threads" && req.method === "GET") {
    if (scope) return json({ error: "Only the primary board lists every thread." }, 403);
    return json({ threads: hub.threadsToSendTo() });
  }

  if (pathname === "/api/t3/action" && req.method === "POST") {
    const sent = await readJson<T3ActionRequest & { key?: unknown; seen?: Partial<SeenCard>; images?: unknown }>(req);
    if (!sent || !sent.action) {
      return badRequest("`action` is required (start | send | signal | show).");
    }
    const notYours = sent.action === "signal" ? whyNotSignal(who) : null;
    if (notYours) return json({ error: notYours }, 403);
    if ("mode" in sent || "ticket" in sent) return badRequest("`mode` is not something you can ask for. A busy thread gets this as its next turn.");
    const { key, seen, images, ...body } = sent;
    const once = !scope && writtenInBrowser(req) && typeof key === "string" && SEND_KEY.test(key);
    const pictures = Array.isArray(images) && images.length > 0 && images.every((id) => typeof id === "string") ? images : undefined;
    if (images !== undefined && !(once && pictures && body.action === "send")) {
      return badRequest("`images` go along only with a message that the human sends from the primary board, as IDs from POST /api/images.");
    }
    // An agent may start and write to threads too, only not as the human
    const acts = body.action === "signal" ? "workflow" : body.action === "show" || body.action === "run" ? null : "message";
    const theirs = acts && (acts === "workflow" || writtenInBrowser(req)) ? await caller.asHuman(acts) : undefined;
    if (theirs?.refused) return theirs.refused;
    const known = Boolean(theirs?.device);
    const result = await (once
      ? hub.runT3ActionOnce(key, body, isSeenCard(seen) ? seen : undefined, pictures, known)
      : hub.runT3Action(known ? body : hub.asNotTheirs(body), scope));
    return json(result, result.ok ? 200 : (result.status ?? 502));
  }

  return null;
}
