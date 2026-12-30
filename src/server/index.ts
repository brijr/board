import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { Access } from "./access";
import { handleApiRequest } from "./api";
import { BoardDb, defaultDbPath } from "./db";
import { Guard, type Handler, type Helper } from "./guard";
import { BoardHub } from "./hub";
import { startMaintenanceScheduler } from "./maintenance";
import { handleMcpRequest, renderLlmsTxt } from "./mcp";
import { NetworkListeners, type NetworkSetup } from "./network";
import { OwnNames } from "./own-names";
import { callerIp, PeerLookup } from "./peers";
import type { PreviewOptions } from "./previews";
import { PushSender, type PushOptions } from "./push";
import {
  createScopeContext,
  type ScopeContext,
  type ScopedListenerConfig,
} from "./scope";
import { WebFiles } from "./web";

export interface StartServerOptions {
  port?: number;
  hostname?: string;
  dbPath?: string;
  hubHost: string;
  boardUrl?: string;
  notifyMacos?: boolean;
  /** Where the built web UI is served from (default dist/web). */
  webDir?: string;
  push?: PushOptions;
  peers?: PeerLookup;
  names?: OwnNames;
  /** How long a waiting agent has to take an answer before it goes to its T3 thread. */
  deliveryGraceMs?: number;
  deliveryGaps?: number[];
  /** Per-thread cooldown between tool-approval alerts (default 10 minutes). */
  approvalCooldownMs?: number;
  /** Minutes the human has after a stop to write back in T3 themselves before it alerts (default 3, and 15 in a conversation). */
  humanActiveWindowMinutes?: number;
  /** Find out what is behind the links in updates. Left out, the board asks nobody. */
  previews?: PreviewOptions;
  /** Run automatic daily SQLite backups and retention pruning (default true for file DBs). */
  maintenance?: boolean;
  /** Optional isolated secondary listeners sharing this DB/hub (e.g. board-work). */
  scopedListeners?: ScopedListenerConfig[];
  /** Also open on other private networks, where everyone needs a key. */
  network?: Partial<Omit<NetworkSetup, "fetch">>;
}

export interface RunningScopedListener {
  name: string;
  config: ScopedListenerConfig;
  scope: ScopeContext;
  server: ReturnType<typeof Bun.serve>;
  stop: () => void;
}

export interface RunningBoardServer {
  server: ReturnType<typeof Bun.serve>;
  hub: BoardHub;
  db: BoardDb;
  scoped: RunningScopedListener[];
  access: Access;
  names: OwnNames;
  helper: Helper;
  network: NetworkListeners | null;
  stop: () => void;
}

const DEFAULT_WEB_DIR = path.resolve(import.meta.dir, "..", "..", "dist", "web");
/** Beside the database but not in it, so its backups have no keys. */
export const ACCESS_FILE = "access.sqlite";
const INSTALL_SCRIPT_PATH = path.resolve(import.meta.dir, "..", "..", "install.sh");

/** Every name an agent is likely to try when looking for instructions. */
const LLMS_PATHS = new Set([
  "/llms.txt",
  "/llm.txt",
  "/llms-full.txt",
  "/.well-known/llms.txt",
  "/agents.md",
  "/claude.md",
  "/instructions",
]);

function createFetchHandler(
  hub: BoardHub,
  peers: PeerLookup,
  web: WebFiles,
  scope?: ScopeContext
): Handler {
  return async (req, server, caller, visit) => {
    const effectiveBoardUrl = scope?.boardUrl ?? visit?.boardUrl ?? hub.boardUrl;
    if (req.method === "OPTIONS") return new Response(null, { status: 204 });

    const url = new URL(req.url);
    const peer = () => peers.find(callerIp(req, server.requestIP(req)?.address));

    if (url.pathname === "/mcp") {
      return handleMcpRequest(req, hub, peer, scope, effectiveBoardUrl, visit?.who);
    }

    if (LLMS_PATHS.has(url.pathname.toLowerCase())) {
      return new Response(renderLlmsTxt(hub, scope, effectiveBoardUrl, visit?.key), {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (
      (url.pathname === "/install.sh" || url.pathname === "/install") &&
      req.method === "GET" &&
      existsSync(INSTALL_SCRIPT_PATH)
    ) {
      return new Response(Bun.file(INSTALL_SCRIPT_PATH), {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    }

    if (url.pathname.startsWith("/api/")) {
      const apiRes = await handleApiRequest(req, url, hub, peer, caller, scope, effectiveBoardUrl, visit?.who);
      if (apiRes) return apiRes;
      return Response.json(
        { error: `No ${req.method} endpoint at ${url.pathname}.`, help: `${effectiveBoardUrl}/llms.txt` },
        { status: 404 }
      );
    }

    // The UI has no client-side routes, so anything else is a wrong path.
    return (
      web.respond(req, url) ??
      new Response(
        `Not found: ${url.pathname}\nAgents: instructions are at ${effectiveBoardUrl}/llms.txt\n`,
        { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } }
      )
    );
  };
}

export function startBoardServer(opts: StartServerOptions): RunningBoardServer {
  const port = opts.port ?? 3333;
  const hostname = opts.hostname ?? "127.0.0.1";
  const web = new WebFiles(path.resolve(opts.webDir ?? DEFAULT_WEB_DIR));
  const dbPath = opts.dbPath ?? defaultDbPath();
  const db = new BoardDb(dbPath);
  const { moved, stayed } = db.moveImagesToFiles();
  if (moved > 0) console.log(`Moved ${moved} pictures out of the database into files.`);
  if (stayed.length > 0) console.error(`Left ${stayed.length} pictures in the database: ${stayed.join(", ")}`);
  const boardUrl = opts.boardUrl || `http://127.0.0.1:${port}`;
  const maintenance =
    dbPath !== ":memory:" && opts.maintenance !== false
      ? startMaintenanceScheduler(db, { dbPath })
      : null;

  const hub = new BoardHub(db, {
    hubHost: opts.hubHost,
    boardUrl,
    notifyMacos: opts.notifyMacos,
    push: new PushSender(db, opts.push),
    deliveryGraceMs: opts.deliveryGraceMs,
    deliveryGaps: opts.deliveryGaps,
    approvalCooldownMs: opts.approvalCooldownMs,
    humanActiveWindowMinutes: opts.humanActiveWindowMinutes,
    previews: opts.previews,
  });
  const peers = opts.peers ?? new PeerLookup();
  const names = opts.names ?? new OwnNames(peers);
  const helper: Helper = { key: randomUUID(), old: false };

  const access = new Access(dbPath === ":memory:" ? dbPath : path.join(path.dirname(dbPath), ACCESS_FILE));
  hub.keyKind = (id) => access.kindOf(id);
  let network: NetworkListeners | null = null;
  // In front of every listener there is, so none of them can answer somebody who isn't let in
  const guard = new Guard({
    hub,
    access,
    isInstructions: (pathname) => LLMS_PATHS.has(pathname.toLowerCase()),
    addresses: () => network?.addresses() ?? [],
    names,
    peers,
    helper,
  });
  // The command line can have removed somebody while the board was down
  guard.sweep();
  const handler = createFetchHandler(hub, peers, web);

  let server: ReturnType<typeof Bun.serve> | null = null;
  const scoped: RunningScopedListener[] = [];
  const stopAll = () => {
    maintenance?.stop();
    network?.stop();
    guard.stop();
    hub.stop();
    for (const s of scoped) s.stop();
    server?.stop(true);
    access.close();
    db.close();
  };

  try {
    server = Bun.serve({
      port,
      hostname,
      idleTimeout: 120,
      fetch: guard.wrap(handler),
    });
  } catch (err) {
    stopAll();
    if (err && typeof err === "object") Object.assign(err, { listenPort: port, listenHost: hostname });
    throw err;
  }
  if (opts.network) {
    network = new NetworkListeners({
      port: server.port ?? port,
      ...opts.network,
      fetch: guard.wrap(handler, { network: true, secure: Boolean(opts.network.cert || opts.network.certKey) }),
    });
  }

  for (const cfg of opts.scopedListeners ?? []) {
    const scopeHost = cfg.hostname ?? "127.0.0.1";
    const initialUrl = (cfg.url || "").trim().replace(/\/$/, "") || `http://127.0.0.1:${cfg.port}`;
    const scope = createScopeContext(cfg, initialUrl);
    hub.addScope(scope);
    let scopedServer: ReturnType<typeof Bun.serve>;
    try {
      scopedServer = Bun.serve({
        port: cfg.port,
        hostname: scopeHost,
        idleTimeout: 120,
        fetch: guard.wrap(createFetchHandler(hub, peers, web, scope), { scope }),
      });
    } catch (err) {
      stopAll();
      if (err && typeof err === "object") Object.assign(err, { listenPort: cfg.port, listenHost: scopeHost, listenScope: cfg.name });
      throw err;
    }
    if (!cfg.url && cfg.port === 0) {
      scope.boardUrl = `http://127.0.0.1:${scopedServer.port}`;
    }
    scoped.push({
      name: scope.policy.name,
      config: cfg,
      scope,
      server: scopedServer,
      stop: () => scopedServer.stop(true),
    });
  }

  return {
    server,
    hub,
    db,
    scoped,
    access,
    names,
    helper,
    network,
    stop: stopAll,
  };
}
