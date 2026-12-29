import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBoardServer, type StartServerOptions } from "../src/server";
import type { CreatePostInput, HookEvent, Post, T3ActionRequest, T3Run, T3Thread } from "../src/shared/types";

/** Replies wait four times this for more, so 80 ms here. */
export const GRACE = 20;
export const QUIET = GRACE * 12;
export const MIN = 60_000;

const cleanups: (() => void)[] = [];
/** Stops what a test started. */
export const cleanUp = () => {
  for (const clean of cleanups.splice(0).reverse()) clean();
};
export const tempDb = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "board-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "board.sqlite");
};

/** A board with a scoped listener, and a T3 that only writes down what it is sent. */
export function start(opts: Partial<StartServerOptions> = {}) {
  const running = startBoardServer({
    port: 0, dbPath: ":memory:", hubHost: "studio", maintenance: false, deliveryGraceMs: GRACE, deliveryGaps: [GRACE],
    scopedListeners: [{ name: "work", port: 0, hosts: ["laptop"], repos: ["os"], url: "http://work.local" }],
    ...opts,
  });
  let stopped = false;
  const stop = () => {
    if (!stopped) running.stop();
    stopped = true;
  };
  cleanups.push(stop);
  const base = `http://127.0.0.1:${running.server.port}`;
  const work = `http://127.0.0.1:${running.scoped[0]!.server.port}`;
  const http = async (method: string, url: string, body?: unknown, headers = {}) => {
    const res = await fetch(url.startsWith("http") ? url : `${base}${url}`, {
      method, headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: (text.startsWith("{") ? JSON.parse(text) : null) as any };
  };
  const mcp = async (name: string, args: Record<string, unknown>, at = base) =>
    (await http("POST", `${at}/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }))
      .json.result.content[0].text as string;

  const threads = new Map<string, T3Thread>();
  const sync = () => {
    for (const host of new Set(["studio", ...[...threads.values()].map((t) => t.host)])) {
      running.hub.syncT3Node({
        host, t3Url: null, relayUrl: host === "studio" ? null : `http://${host}`, projects: [], workflowQuestions: [],
        threads: [...threads.values()].filter((t) => t.host === host),
      });
    }
  };
  const thread = (id: string, extra: Partial<T3Thread> = {}) => {
    threads.set(id, {
      id, host: "studio", t3Url: null, projectId: "p", projectTitle: "shop", title: id, provider: "claude",
      branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "idle",
      latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [], ...threads.get(id), ...extra,
    });
    sync();
  };
  /** An agent that posted from its own thread, `t-<name>`, a while ago. */
  const agent = (name: string, extra: Partial<CreatePostInput> = {}) => {
    const threadId = extra.threadId === undefined ? `t-${name}` : extra.threadId;
    const { id } = running.db.createPost({ agent: name, host: "studio", repo: "shop", state: "done", message: "Hi", ...extra, threadId }, "studio");
    running.db.db.query("UPDATE posts SET created_at = ?1 WHERE id = ?2").run(new Date(Date.now() - 5 * MIN).toISOString(), id);
    if (threadId) thread(threadId, { host: extra.host ?? "studio" });
  };

  const sent: Array<T3ActionRequest & { scoped: boolean }> = [];
  const t3 = { ok: true, run: { status: "completed", ranMs: 3000 } as T3Run, hold: null as Promise<void> | null };
  running.hub.runT3Action = async (req, scope) => {
    if (req.action === "run") return { ok: true, output: t3.run };
    sent.push({ ...req, scoped: Boolean(scope) });
    await t3.hold;
    if (!t3.ok) return { ok: false, error: "asleep" };
    return { ok: true, output: { threadId: req.threadId, runId: `r${sent.length}`, messageId: "m", delivery: "started" } };
  };
  /** What was sent to an agent's thread. */
  const to = (name: string) => sent.filter((s) => s.threadId === `t-${name}`).map((s) => s.message!);
  const ask = async (extra: Record<string, unknown> = {}, at = base) => {
    const res = await http("POST", `${at}/api/posts`, {
      agent: "lead", host: "studio", repo: "shop", branch: "feat/limits", state: "needs-you", message: "Which limiter do we use?", threadId: "t-lead", ...extra,
    });
    return res.json.id as string;
  };
  const reply = (id: string, author: string, message: string, extra = {}, at = base) =>
    mcp("board_reply", { post_id: id, author, message, ...extra }, at);
  /** Typed on the board itself. */
  const human = (id: string, message: string) =>
    http("POST", `/api/posts/${id}/replies`, { message, author: "you", source: "human" }, { origin: base });
  const optIn = (name: string, url: string, events?: HookEvent[], extra = {}) => http("POST", "/api/hooks", { agent: name, url, events, ...extra });
  const until = async (what: () => unknown, ms = 3000) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(5)) if (await what()) return;
    throw new Error(`Never happened: ${what}`);
  };
  const waiting = () => running.db.listDeliveries().filter((d) => d.wake);
  return { ...running, stop, base, work, http, mcp, sync, thread, agent, sent, t3, to, ask, reply, human, optIn, until, waiting, post: (id: string): Post => running.db.getPost(id)! };
}

/** Somebody's webhook, which checks every signature itself. */
export function receiver(key = "a-test-key") {
  const secret = `whsec_${Buffer.from(key).toString("base64")}`;
  const got: any[] = [];
  const bad: string[] = [];
  const never = { wait: null as Promise<void> | null };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = await req.text();
      const signed = `${req.headers.get("webhook-id")}.${req.headers.get("webhook-timestamp")}.${body}`;
      const want = `v1,${createHmac("sha256", Buffer.from(key)).update(signed).digest("base64")}`;
      if (req.headers.get("webhook-signature") !== want) bad.push(body);
      got.push(JSON.parse(body));
      await never.wait;
      return new Response("ok");
    },
  });
  cleanups.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/hook`, secret, got, bad, never, of: (event: string) => got.filter((g) => g.event === event) };
}
