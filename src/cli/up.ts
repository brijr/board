import { existsSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { startBoardServer } from "../server";
import { whereToListen } from "../server/network";
import { bareIp, isTailnet } from "../shared/addresses";
import { homeNote, setting } from "../shared/home";
import { setupPrompt } from "../shared/prompt";
import type { NeedsYouItem, Post, Reply } from "../shared/types";
import {
  configureTailscaleServe,
  detectLocalT3Url,
  getLocalHostname,
  getTailscaleInfo,
  type TailscaleInfo,
} from "../shared/tailscale";
import {
  isValidTsnetHostname,
  startTsnetProxy,
  tsnetStateDir,
  type TsnetProxyHandle,
  type TsnetProxyOptions,
} from "../shared/tsnet";
import { hasLocalT3 } from "../t3/reader";
import { startLocalT3Watcher } from "../t3/relay";
import { configTrouble, loadAppleKey, loadConfig, relayFrom, saveConfig } from "./config";
import {
  installLaunchdService,
  isMacOS,
  isServiceInstalled,
  isServiceRunning,
  promptYesNo,
} from "./service";
import {
  ansi,
  clockNow,
  copyToClipboard,
  formatNeedsYouAlert,
  formatPostEvent,
  formatReplyEvent,
  formatT3Log,
  kvLine,
  link,
  openUrlInBrowser,
  renderActiveSnapshot,
} from "./ui";

export interface UpFlags {
  port: number;
  httpsPort: number;
  tailscale: boolean;
  t3: boolean;
  notify: boolean;
  service: boolean;
  noPrompt: boolean;
  dbPath?: string;
  name?: string;
  url?: string;
  bind?: string;
  /** Open to other private networks too: on one address, or on all of them. */
  network?: string | true;
}

export async function ensureWebBuilt(root = path.resolve(import.meta.dir, "..", "..")): Promise<void> {
  const indexHtml = path.join(root, "dist", "web", "index.html");
  if (existsSync(indexHtml)) return;
  const bunDir = path.dirname(process.execPath);
  const envPath = [bunDir, process.env.PATH].filter(Boolean).join(path.delimiter);
  const proc = Bun.spawn([process.execPath, "run", path.join(root, "scripts", "build-web.ts")], {
    cwd: root,
    env: { ...process.env, PATH: envPath },
    stdout: "ignore",
    stderr: "pipe",
  });
  await proc.exited;
}

/** What Tailscale says. When the board is to listen on an address of its kind, once it is connected. */
async function tailscaleFor(bind?: string): Promise<TailscaleInfo> {
  let ts = await getTailscaleInfo();
  if (!bind || !isTailnet(bareIp(bind))) return ts;
  for (const end = Date.now() + 30_000; ts.off && Date.now() < end; ts = await getTailscaleInfo()) await Bun.sleep(1000);
  return ts;
}

/** Whether an error from Bun.serve means the TCP port is already in use. */
export function isPortInUseError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; errno?: unknown; message?: unknown };
  if (e.code === "EADDRINUSE" || e.errno === -98 || e.errno === -48) return true;
  return typeof e.message === "string" && /EADDRINUSE|port \d+.*in use|address already in use/i.test(e.message);
}

/** Which port and host failed to bind, preferring the listener that actually threw. */
export function portConflictTarget(
  err: unknown,
  fallbackPort: number,
  fallbackHost = "127.0.0.1"
): { port: number; hostname: string; scope?: string } {
  const e = err && typeof err === "object" ? (err as { listenPort?: unknown; listenHost?: unknown; listenScope?: unknown }) : {};
  return {
    port: typeof e.listenPort === "number" ? e.listenPort : fallbackPort,
    hostname: typeof e.listenHost === "string" ? e.listenHost : fallbackHost,
    scope: typeof e.listenScope === "string" ? e.listenScope : undefined,
  };
}

/** One plain line explaining a port conflict: whether Board itself is already there, or how to pick another port. */
export async function describePortConflict(port: number, hostname = "127.0.0.1", scope?: string): Promise<string> {
  const probeHost = !hostname || hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname;
  const bracketed = probeHost.includes(":") && !probeHost.startsWith("[") ? `[${probeHost}]` : probeHost;
  try {
    const res = await fetch(`http://${bracketed}:${port}/api/health`, {
      signal: AbortSignal.timeout(1000),
    });
    if (res.ok) {
      const data = (await res.json()) as { ok?: unknown; mcpUrl?: unknown };
      if (data.ok === true && typeof data.mcpUrl === "string" && data.mcpUrl.endsWith("/mcp")) {
        const uiUrl = data.mcpUrl.replace(/\/mcp$/, "");
        return `Board is already running on port ${port} (${uiUrl}).`;
      }
    }
  } catch {
    // Not Board, or not an HTTP server
  }
  if (scope) {
    return `Port ${port} (for scope "${scope}") is already in use by another program. Change its port in config.json.`;
  }
  const nextPort = port < 65535 ? port + 1 : 3334;
  return `Port ${port} is already in use by another program. Try \`board up --port ${nextPort}\`.`;
}

/** One plain line for a single-computer board explaining how to reach it from a phone. */
export function localOnlyPhoneHint(boardUrl: string, hasNetwork: boolean): string | null {
  if (hasNetwork || !boardUrl.startsWith("http://127.0.0.1")) return null;
  return "Only this computer can reach it. For your phone, install Tailscale or run `board network on`.";
}

export async function runUp(flags: UpFlags): Promise<void> {
  await ensureWebBuilt();

  // The first is the board's address. Others lead to it too, so one it had before keeps working
  const names = (flags.name ?? "").toLowerCase().split(",").map((n) => n.trim()).filter(Boolean);
  const [tsnetName, ...otherNames] = names;
  const publicUrl =
    (flags.url || setting("PUBLIC_URL") || "").trim().replace(/\/$/, "") || undefined;

  if (!names.every(isValidTsnetHostname)) {
    console.error(
      `Invalid --name "${flags.name}". Use lowercase letters, numbers, and hyphens (e.g. "board").`
    );
    process.exit(1);
  }

  const ts = await tailscaleFor(flags.bind);
  const hubHost = ts.hostName || getLocalHostname();

  // Handle macOS launchd service detection & first-run opt-in prompt
  if (!flags.service && isMacOS()) {
    const svc = await isServiceRunning();
    if (svc.running) {
      const cfg = loadConfig();
      const url = cfg.url || `http://127.0.0.1:${flags.port}`;
      console.log("");
      console.log(
        `  ${ansi.green("●")} ${ansi.bold("Board")} ${ansi.dim(
          `service already running${svc.pid ? ` (pid ${svc.pid})` : ""}`
        )}`
      );
      console.log("");
      console.log(kvLine("UI", link(url)));
      console.log(kvLine("MCP", ansi.cyan(link(`${url}/mcp`))));
      console.log("");
      console.log(
        `  ${ansi.dim("Use")} ${ansi.bold("board watch")} ${ansi.dim("to follow live, or")} ${ansi.bold(
          "board service restart"
        )} ${ansi.dim("to reload.")}`
      );
      if (flags.network) console.log(`  ${ansi.dim("To open it to other networks, run")} ${ansi.bold("board network on")}`);
      console.log("");
      return;
    }

    const cfg = loadConfig();
    if (!isServiceInstalled() && !cfg.servicePrompted && !flags.noPrompt && process.stdin.isTTY) {
      console.log("");
      const yes = await promptYesNo("Run Board in the background across reboots (launchd)?");
      if (!configTrouble()) saveConfig({ ...cfg, servicePrompted: true });
      if (yes) {
        const installed = await installLaunchdService({
          port: flags.port,
          httpsPort: flags.httpsPort,
          tailscale: flags.tailscale,
          t3: flags.t3,
          notify: flags.notify,
          dbPath: flags.dbPath,
          name: names.join(",") || undefined,
          url: publicUrl,
          bind: flags.bind,
          network: flags.network,
        });
        if (!installed.ok) {
          console.error(`  ${ansi.red("✖")} Failed to install launchd service: ${installed.error}`);
          console.log(ansi.dim("  Falling back to foreground mode…"));
        } else {
          // Wait briefly for the launched daemon to write config/start listening
          for (let i = 0; i < 15; i++) {
            try {
              const r = await fetch(`http://127.0.0.1:${flags.port}/api/health`);
              if (r.ok) {
                const h = (await r.json()) as { mcpUrl?: string };
                const mcpUrl = h.mcpUrl || `http://127.0.0.1:${flags.port}/mcp`;
                const uiUrl = mcpUrl.replace(/\/mcp$/, "");
                console.log("");
                console.log(`  ${ansi.green("●")} ${ansi.bold("Board")} ${ansi.dim(`· ${hubHost} · launchd`)}`);
                console.log("");
                console.log(kvLine("UI", link(uiUrl)));
                console.log(kvLine("MCP", ansi.cyan(link(mcpUrl))));
                const phoneHint = localOnlyPhoneHint(uiUrl, Boolean(flags.network || cfg.network));
                if (phoneHint) console.log(`\n  ${ansi.dim(phoneHint)}`);
                console.log("");
                console.log(
                  `  ${ansi.dim("Manage with")} ${ansi.bold("board service status")} ${ansi.dim("/")} ${ansi.bold(
                    "uninstall"
                  )} ${ansi.dim("· follow live with")} ${ansi.bold("board watch")}`
                );
                console.log("");
                return;
              }
            } catch {
              // Wait for startup
            }
            await Bun.sleep(200);
          }
          console.log(`  ${ansi.green("✓")} Installed launchd service (${installed.plist})`);
          console.log(`  ${ansi.dim("logs:")} ${installed.logPath}`);
          return;
        }
      }
    }
  }

  let boardUrl = `http://127.0.0.1:${flags.port}`;
  // Whoever can reach this can start agents, so stay off the local network
  let bind = "127.0.0.1";
  const direct = `http://${ts.dnsName}:${flags.port}`;
  let serveNote: string | null = null;
  if (publicUrl) {
    boardUrl = publicUrl;
  } else if (tsnetName) {
    // A new name has to be approved on the tailnet first. Until it is, the board stays where it was
    const before = loadConfig().url ?? "";
    boardUrl = otherNames.some((name) => before.startsWith(`https://${name}.`))
      ? before
      : ts.tailnetName
        ? `https://${tsnetName}.${ts.tailnetName}`
        : `http://127.0.0.1:${flags.port}`;
  } else if (flags.tailscale && ts.available && ts.dnsName) {
    const served = await configureTailscaleServe(flags.port, flags.httpsPort);
    if (served.ok && served.url) {
      boardUrl = served.url;
    } else {
      boardUrl = direct;
      if (served.error) serveNote = served.error;
    }
  } else if (ts.available && ts.dnsName) {
    boardUrl = direct;
  }
  if (boardUrl === direct && ts.ipv4) bind = ts.ipv4;

  const trouble = configTrouble();
  if (trouble) {
    console.error(`${trouble} Board starts without what it says and leaves the file alone.`);
    console.error("Until it is repaired, the iPhone app gets no notifications: only that file says whose key to send them with.");
  }
  const { scopes: configuredScopes = [], network: configured } = loadConfig();
  const listening = whereToListen({
    bind: flags.bind,
    network: flags.network ? { ...configured, address: flags.network === true ? undefined : flags.network } : configured,
    usual: bind,
    tailscaleIps: ts.ipv4 ? [ts.ipv4] : [],
    tailscaleOff: ts.off,
    own: Object.values(networkInterfaces()).flatMap((all) => (all ?? []).map(({ address }) => address)),
  });
  if (listening.later) {
    // In the background it is started again until it can be done
    console.error(listening.later);
    process.exit(1);
  }
  if (listening.refused) {
    console.error(listening.refused);
    // In the background nobody reads that, and the board would be gone
    if (!flags.service) process.exit(1);
    console.error("Until that is changed, only this computer and your tailnet reach Board.");
  }

  let running: ReturnType<typeof startBoardServer>;
  try {
    running = startBoardServer({
      port: flags.port,
      hostname: listening.hostname,
      network: listening.network,
      dbPath: flags.dbPath,
      hubHost,
      boardUrl,
      notifyMacos: flags.notify,
      scopedListeners: configuredScopes,
      push: { apple: loadAppleKey(), relay: relayFrom() },
      previews: {},
    });
  } catch (err) {
    if (isPortInUseError(err)) {
      const target = portConflictTarget(err, flags.port, listening.hostname);
      console.error(await describePortConflict(target.port, target.hostname, target.scope));
      process.exit(1);
    }
    throw err;
  }

  for (const name of names) running.names.add(name);
  // Tailscale can have given it another name than it was asked for
  const isAt = (url: string) => running.names.add(new URL(url).hostname);
  const startNode = async (opts: Omit<TsnetProxyOptions, "key">) => {
    // From now on, what other programs here pass on doesn't say for certain who it is
    running.helper.used = true;
    const node = await startTsnetProxy({ ...opts, key: running.helper.key });
    running.helper.old ||= node.old === true;
    return node;
  };

  const remember = (url: string) => {
    if (!configTrouble()) saveConfig({ ...loadConfig(), url });
  };

  let isUp = false;
  /** Tells agents and the command line where the board is: the first name once it is up, and another one until then. */
  const moveTo = (url: string, first: boolean) => {
    if (isUp && !first) return;
    isUp = true;
    boardUrl = publicUrl || url;
    running.hub.setBoardUrl(boardUrl);
    remember(boardUrl);
  };

  const extraTsnetHandles: TsnetProxyHandle[] = [];
  for (const listener of running.scoped) {
    const scopeTsnet = listener.config.tsnetName?.trim().toLowerCase();
    if (!scopeTsnet) continue;
    if (!isValidTsnetHostname(scopeTsnet)) {
      console.error(
        `  ${ansi.yellow("!")} scope "${listener.name}": invalid tsnetName "${listener.config.tsnetName}", skipping tsnet.`
      );
      continue;
    }
    const authUrlPath = path.join(tsnetStateDir(scopeTsnet), "auth-url.txt");
    const handle = await startNode({
      hostname: scopeTsnet,
      target: `http://127.0.0.1:${listener.server.port}`,
      onAuthUrl: (authUrl) => {
        try {
          writeFileSync(authUrlPath, authUrl + "\n", { encoding: "utf8", mode: 0o600 });
        } catch {
          // Best-effort
        }
        console.log("");
        console.log(`  ${ansi.yellow("●")} ${ansi.bold(`Authorize scoped node "${scopeTsnet}" (${listener.name}):`)}`);
        console.log(`    ${ansi.cyan(link(authUrl))}`);
        console.log("");
      },
      onReady: (url) => {
        isAt(url);
        try {
          rmSync(authUrlPath, { force: true });
        } catch {
          // Ignore
        }
        const effectiveUrl = listener.config.url?.trim().replace(/\/$/, "") || url;
        listener.scope.boardUrl = effectiveUrl;
        console.log(`  ${ansi.green("✓")} tsnet [scope:${listener.name}] ready at ${effectiveUrl}`);
      },
      onError: (msg) => {
        console.error(`  ${ansi.yellow("!")} tsnet [scope:${listener.name}]: ${msg}`);
      },
    });
    extraTsnetHandles.push(handle);
    void handle.ready.then((res) => {
      if (!res.ok) {
        console.error(`  ${ansi.red("✖")} tsnet [scope:${listener.name}] failed: ${res.error}`);
      }
    });
  }

  for (const name of otherNames) {
    const handle = await startNode({
      hostname: name,
      target: `http://127.0.0.1:${flags.port}`,
      onAuthUrl: (authUrl) => {
        console.log(`\n  ${ansi.yellow("●")} ${ansi.bold(`Authorize "${name}" on your tailnet:`)}\n    ${ansi.cyan(link(authUrl))}\n`);
      },
      onReady: (url) => {
        isAt(url);
        moveTo(url, false);
        console.log(`  ${ansi.green("✓")} Also at ${url}`);
      },
      onError: (msg) => console.error(`  ${ansi.yellow("!")} tsnet [${name}]: ${msg}`),
    });
    extraTsnetHandles.push(handle);
    void handle.ready.then((res) => {
      if (!res.ok) console.error(`  ${ansi.red("✖")} tsnet [${name}] failed: ${res.error}`);
    });
  }

  let tsnetHandle: TsnetProxyHandle | null = null;
  if (tsnetName) {
    if (!flags.service) {
      console.log(`\n  ${ansi.dim(`Starting Tailscale node "${tsnetName}"…`)}`);
    }
    tsnetHandle = await startNode({
      hostname: tsnetName,
      target: `http://127.0.0.1:${flags.port}`,
      onAuthUrl: (authUrl) => {
        console.log("");
        console.log(`  ${ansi.yellow("●")} ${ansi.bold(`Authorize "${tsnetName}" on your tailnet:`)}`);
        console.log(`    ${ansi.cyan(link(authUrl))}`);
        console.log("");
      },
      onReady: (url) => {
        isAt(url);
        moveTo(url, true);
        if (flags.service) {
          console.log(`  ${ansi.green("✓")} tsnet ready at ${boardUrl}`);
        }
      },
      onError: (msg) => {
        console.error(`  ${ansi.yellow("!")} tsnet: ${msg}`);
      },
    });

    if (!flags.service) {
      const res = await tsnetHandle.ready;
      if (!res.ok) {
        console.error(`  ${ansi.red("✖")} tsnet failed: ${res.error}`);
        tsnetHandle.stop();
        running.stop();
        process.exit(1);
      }
      if (res.url && !publicUrl) {
        boardUrl = res.url;
        running.hub.setBoardUrl(boardUrl);
      }
    } else {
      void tsnetHandle.ready.then((res) => {
        if (!res.ok) {
          console.error(`  ${ansi.red("✖")} tsnet failed: ${res.error}`);
        }
      });
    }
  }

  const existingCfg = loadConfig();
  if (
    publicUrl ||
    tsnetName ||
    !existingCfg.url ||
    existingCfg.url.startsWith("http://127.0.0.1")
  ) {
    remember(boardUrl);
  }

  let t3Watcher: ReturnType<typeof startLocalT3Watcher> = null;
  let t3Label = "";
  if (flags.t3 && hasLocalT3()) {
    const t3Url = await detectLocalT3Url();
    t3Watcher = startLocalT3Watcher(running.hub, { host: hubHost, t3Url });
    await t3Watcher?.refreshNow();
    const localNode = running.hub.db.getT3Node(hubHost);
    const pCount = localNode?.payload.projects.length ?? 0;
    t3Label = ` · T3 (${pCount})`;
  }

  const mcpUrl = running.hub.mcpUrl;

  console.log("");
  console.log(`  ${ansi.green("●")} ${ansi.bold("Board")} ${ansi.dim(`· ${hubHost}${t3Label}`)}`);
  console.log("");
  console.log(kvLine("UI", link(running.hub.boardUrl)));
  console.log(kvLine("MCP", ansi.cyan(link(mcpUrl))));
  const phoneHint = !flags.service ? localOnlyPhoneHint(running.hub.boardUrl, Boolean(running.network)) : null;
  if (phoneHint) console.log(`\n  ${ansi.dim(phoneHint)}`);
  if (running.network) {
    await running.network.ready;
    const [first, ...others] = running.network.addresses();
    console.log(kvLine("LAN", first ? `${link(first)} ${ansi.dim("(needs a key)")}` : running.network.problem ? `${ansi.yellow("!")} ${running.network.problem}` : ansi.dim("no other private network here right now")));
    for (const address of others) console.log(kvLine("", link(address)));
    console.log(`\n  ${ansi.dim("Let an agent in with")} ${ansi.bold("board access add <name>")}${ansi.dim(", yourself with")} ${ansi.bold("board access invite")}`);
  }
  if (listening.note) console.log(`\n  ${ansi.yellow("!")} ${listening.note}`);
  for (const listener of running.scoped) {
    console.log(
      kvLine(
        `Scope:${listener.name}`,
        `${link(listener.scope.boardUrl)} ${ansi.dim(`(127.0.0.1:${listener.server.port})`)}`
      )
    );
  }
  const note = homeNote();
  if (note) console.log(`\n  ${ansi.dim(note)}`);
  if (serveNote && !flags.service) {
    console.log("");
    console.log(`  ${ansi.yellow("!")} ${ansi.dim(`HTTPS via tailscale serve wasn't enabled (${serveNote.split("\n")[0]}).`)}`);
  }

  if (!flags.service && process.stdin.isTTY) {
    console.log("");
    console.log(
      ansi.dim("  ") +
        `${ansi.bold("c")} ${ansi.dim("copy mcp")}  ` +
        `${ansi.bold("s")} ${ansi.dim("status")}  ` +
        `${ansi.bold("o")} ${ansi.dim("open")}  ` +
        `${ansi.bold("q")} ${ansi.dim("quit")}`
    );
  }
  console.log("");

  const unsub = running.hub.subscribe((ev) => {
    if (ev.type === "post") {
      console.log(formatPostEvent(ev.data as Post));
    } else if (ev.type === "reply") {
      console.log(formatReplyEvent(ev.data as Reply));
    } else if (ev.type === "needs_you") {
      const item = ev.data as NeedsYouItem;
      if (item.kind !== "post") {
        console.log(formatNeedsYouAlert(item));
      }
    } else if (ev.type === "t3_sync") {
      const info = ev.data as {
        host: string;
        projectCount: number;
        activeCount: number;
        firstSync: boolean;
      };
      if (info.firstSync && info.host !== hubHost) {
        console.log(formatT3Log(info.host, `joined · ${info.projectCount} projects`));
      } else if (!info.firstSync) {
        console.log(formatT3Log(info.host, `${info.activeCount} active`));
      }
    }
  });

  const shutdown = () => {
    if (!flags.service && process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore
      }
    }
    unsub();
    t3Watcher?.stop();
    tsnetHandle?.stop();
    for (const h of extraTsnetHandles) h.stop();
    running.stop();
    console.log(`\n${ansi.gray(clockNow())}  ${ansi.dim("Stopped.")}`);
    process.exit(0);
  };

  if (!flags.service && process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", async (chunk: string) => {
        if (chunk === "\u0003" || chunk === "q" || chunk === "Q") {
          shutdown();
          return;
        }
        if (chunk === "c" || chunk === "C") {
          const ok = await copyToClipboard(setupPrompt(running.hub.boardUrl));
          console.log(
            `  ${ansi.gray(clockNow())}  ${ok ? ansi.green("✓") : ansi.yellow("·")} ${
              ok ? "Copied setup prompt." : "Clipboard unavailable."
            }`
          );
          return;
        }
        if (chunk === "o" || chunk === "O") {
          openUrlInBrowser(running.hub.boardUrl);
          return;
        }
        if (chunk === "s" || chunk === "S") {
          console.log("");
          console.log(renderActiveSnapshot(running.hub.getState()));
          console.log("");
        }
      });
    } catch {
      // Non-fatal
    }
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
