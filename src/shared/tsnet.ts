import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { boardHomeDir, ownFile } from "./home";

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidTsnetHostname(name: string): boolean {
  return HOSTNAME_RE.test(name);
}

export function tsnetSourceDir(): string {
  return path.resolve(import.meta.dir, "..", "..", "tsnet");
}

export function tsnetBinaryPath(): string {
  const ext = process.platform === "win32" ? ".exe" : "";
  return ownFile(path.join(boardHomeDir(), "bin"), `board-tsnet${ext}`);
}

export function tsnetStateDir(hostname: string): string {
  return path.join(boardHomeDir(), "tsnet", hostname);
}

function needsRebuild(binPath: string, srcDir: string): boolean {
  if (!existsSync(binPath)) return true;
  try {
    const binMtime = statSync(binPath).mtimeMs;
    for (const file of ["main.go", "proxy.go", "go.mod", "go.sum"]) {
      const p = path.join(srcDir, file);
      if (existsSync(p) && statSync(p).mtimeMs > binMtime) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/** Why the one at a path couldn't be built. Each name the board has asks, and one try is enough. */
const failed = new Map<string, string>();

export async function ensureTsnetBinary(): Promise<{
  ok: boolean;
  binPath: string;
  /** From an earlier version, because a new one couldn't be built. */
  old?: boolean;
  error?: string;
}> {
  const binPath = tsnetBinaryPath();
  const srcDir = tsnetSourceDir();

  if (!needsRebuild(binPath, srcDir)) {
    return { ok: true, binPath };
  }

  const error = failed.get(binPath) ?? (await build(srcDir, binPath));
  if (error === null) return { ok: true, binPath };
  failed.set(binPath, error);
  // One built for an earlier version still works, so an update never takes the address away
  return existsSync(binPath) ? { ok: true, binPath, old: true, error } : { ok: false, binPath, error };
}

/** Builds the helper, or says why it can't. What is there is only replaced by one that is done. */
async function build(srcDir: string, binPath: string): Promise<string | null> {
  if (!existsSync(path.join(srcDir, "main.go"))) return `tsnet helper source not found at ${srcDir}`;
  const goBin = Bun.which("go", { PATH: process.env.PATH });
  if (!goBin) return "Go is required to build the tsnet helper (install Go or use --url with your own proxy).";

  const made = `${binPath}.${process.pid}`;
  try {
    mkdirSync(path.dirname(binPath), { recursive: true });
    const proc = Bun.spawn([goBin, "build", "-trimpath", "-ldflags=-s -w", "-o", made, "."], {
      cwd: srcDir,
      stdout: "ignore",
      stderr: "pipe",
      // It can be waiting for a download, and the address is only there after this
      timeout: existsSync(binPath) ? 120_000 : undefined,
    });
    const stderr = await new Response(proc.stderr).text();
    const exit = await proc.exited;
    if (exit !== 0) return stderr.trim() || `go build ${proc.signalCode ? "took too long" : `exited with code ${exit}`}`;
    renameSync(made, binPath);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  } finally {
    rmSync(made, { force: true });
  }
}

export interface TsnetProxyOptions {
  hostname: string;
  target: string;
  /** What it shows the board, so it knows who passes callers on. */
  key: string;
  stateDir?: string;
  onAuthUrl?: (url: string) => void;
  onReady?: (url: string) => void;
  onError?: (message: string) => void;
}

export interface TsnetProxyHandle {
  /** From an earlier version, which doesn't know about the key. */
  old?: boolean;
  ready: Promise<{ ok: boolean; url?: string; error?: string }>;
  stop: () => void;
}

async function readLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (line.length > 0) onLine(line);
        idx = buf.indexOf("\n");
      }
    }
    const tail = buf.trim();
    if (tail.length > 0) onLine(tail);
  } catch {
    // Stream closed on shutdown
  }
}

/**
 * Ends a helper that was left behind by a board that was killed, or it goes on answering for the same name.
 * That is only one which was started with this very command, and which has no board any more to look after it.
 */
async function endLeftover(command: string): Promise<void> {
  const left = () =>
    Bun.spawnSync(["/bin/ps", "xwwo", "pid=,ppid=,command="])
      .stdout.toString()
      .split("\n")
      .map((line) => /^\s*(\d+)\s+1\s+(.*)$/.exec(line))
      .filter((found) => found?.[2]!.startsWith(command))
      .map((found) => Number(found![1]));
  try {
    for (const pid of left()) process.kill(pid, "SIGTERM");
    // It takes up to three seconds to finish what it is doing
    for (let tries = 0; tries < 50 && left().length > 0; tries++) await Bun.sleep(100);
  } catch {
    // There is no `ps` here, or it has just ended by itself
  }
}

export async function startTsnetProxy(
  opts: TsnetProxyOptions
): Promise<TsnetProxyHandle> {
  const built = await ensureTsnetBinary();
  if (!built.ok) {
    return {
      ready: Promise.resolve({ ok: false, error: built.error }),
      stop: () => {},
    };
  }
  if (built.old) opts.onError?.(`using the helper from before, since a new one can't be built: ${built.error}`);

  const stateDir = opts.stateDir || tsnetStateDir(opts.hostname);
  mkdirSync(stateDir, { recursive: true });
  const command = [built.binPath, "--hostname", opts.hostname, "--dir", stateDir, "--target"];
  await endLeftover(`${command.join(" ")} `);

  let stopped = false;
  let currentProc: ReturnType<typeof Bun.spawn> | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let readySettled = false;
  let resolveReady!: (res: { ok: boolean; url?: string; error?: string }) => void;

  const ready = new Promise<{ ok: boolean; url?: string; error?: string }>((resolve) => {
    resolveReady = (res) => {
      if (readySettled) return;
      readySettled = true;
      resolve(res);
    };
  });

  let backoffMs = 2000;

  const spawnChild = () => {
    if (stopped) return;
    let lastErr = "";

    const proc = Bun.spawn([...command, opts.target], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, BOARD_HELPER_KEY: opts.key },
    });
    currentProc = proc;

    if (proc.stdout && typeof proc.stdout !== "number") {
      void readLines(proc.stdout, (line) => {
        if (line.startsWith("AUTH_URL ")) {
          const authUrl = line.slice("AUTH_URL ".length).trim();
          if (authUrl) opts.onAuthUrl?.(authUrl);
          return;
        }
        if (line.startsWith("READY ")) {
          const url = line.slice("READY ".length).trim();
          backoffMs = 2000;
          if (url) {
            opts.onReady?.(url);
            resolveReady({ ok: true, url });
          }
        }
      });
    }

    if (proc.stderr && typeof proc.stderr !== "number") {
      void readLines(proc.stderr, (line) => {
        lastErr = line;
        opts.onError?.(line);
      });
    }

    void proc.exited.then((code) => {
      if (currentProc === proc) currentProc = null;
      if (stopped) {
        resolveReady({ ok: false, error: "Stopped" });
        return;
      }
      if (!readySettled) {
        resolveReady({
          ok: false,
          error: lastErr || `board-tsnet exited with code ${code}`,
        });
        return;
      }
      // Unexpected exit after becoming ready: restart with backoff
      const delay = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 15_000);
      restartTimer = setTimeout(() => {
        restartTimer = null;
        spawnChild();
      }, delay);
    });
  };

  spawnChild();

  return {
    old: built.old,
    ready,
    stop: () => {
      stopped = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      if (currentProc) {
        try {
          currentProc.kill("SIGTERM");
        } catch {
          // Ignore
        }
        currentProc = null;
      }
    },
  };
}
