import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { boardHomeDir, homeNote, ownFile } from "../shared/home";
import { ansi } from "./ui";

/**
 * What launchd knows the service by. One that was installed as Bodo keeps its name, so an update never
 * starts a second one on the same database and port.
 */
const LABELS = ["com.brijr.board", "com.brijr.bodo"] as const;
type Label = (typeof LABELS)[number];

export function plistPath(label: Label): string {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
}

const installedLabels = (): Label[] => LABELS.filter((label) => existsSync(plistPath(label)));

export function isMacOS(): boolean {
  return process.platform === "darwin";
}

export function isServiceInstalled(): boolean {
  return isMacOS() && installedLabels().length > 0;
}

function getUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 501;
}

async function runLaunchctl(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["launchctl", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exit = await proc.exited;
  return { ok: exit === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

interface ServiceState {
  label: Label;
  installed: boolean;
  /** launchd has it, running or not. */
  loaded: boolean;
  running: boolean;
  pid: number | null;
}

async function stateOf(label: Label): Promise<ServiceState> {
  const res = await runLaunchctl(["print", `gui/${getUid()}/${label}`]);
  const pidMatch = res.ok ? res.stdout.match(/pid\s*=\s*(\d+)/) : null;
  const stateRunning = res.ok && /state\s*=\s*running/.test(res.stdout);
  const pid = pidMatch ? Number(pidMatch[1]) : null;
  return { label, installed: existsSync(plistPath(label)), loaded: res.ok, running: stateRunning || Boolean(pid), pid };
}

/** The services that are here under either name. */
async function services(): Promise<ServiceState[]> {
  return (await Promise.all(LABELS.map(stateOf))).filter((s) => s.installed || s.loaded);
}

export async function isServiceRunning(): Promise<{ running: boolean; pid: number | null }> {
  if (!isMacOS()) return { running: false, pid: null };
  return (await services()).find((s) => s.running) ?? { running: false, pid: null };
}

/** Stops one and waits until launchd has let go of it. */
async function bootOut(label: Label): Promise<boolean> {
  await runLaunchctl(["bootout", `gui/${getUid()}/${label}`]);
  for (let attempt = 0; attempt < 25; attempt++) {
    if (!(await stateOf(label)).loaded) return true;
    await Bun.sleep(200);
  }
  return false;
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface InstallServiceOptions {
  port?: number;
  httpsPort?: number;
  tailscale?: boolean;
  t3?: boolean;
  notify?: boolean;
  dbPath?: string;
  name?: string;
  url?: string;
  bind?: string;
  network?: string | true;
}

export async function installLaunchdService(
  opts: InstallServiceOptions = {}
): Promise<{ ok: boolean; label: Label; plist: string; logPath: string; error?: string }> {
  const [label = LABELS[0]] = installedLabels();
  const targetPlist = plistPath(label);
  if (!isMacOS()) {
    return {
      ok: false,
      label,
      plist: targetPlist,
      logPath: "",
      error: "launchd is only supported on macOS.",
    };
  }

  const home = os.homedir();
  const boardDir = boardHomeDir();
  mkdirSync(boardDir, { recursive: true });
  mkdirSync(path.dirname(targetPlist), { recursive: true });

  const bunBin = process.execPath;
  const entryScript = path.resolve(import.meta.dir, "..", "..", "bin", "board.ts");

  const programArgs = [bunBin, "run", entryScript, "up", "--service"];
  if (opts.port && opts.port !== 3333) programArgs.push("--port", String(opts.port));
  if (opts.httpsPort && opts.httpsPort !== 8443) {
    programArgs.push("--https-port", String(opts.httpsPort));
  }
  if (opts.name) programArgs.push("--name", opts.name);
  if (opts.url) programArgs.push("--url", opts.url);
  if (opts.bind) programArgs.push("--bind", opts.bind);
  if (opts.network) programArgs.push("--network", ...(opts.network === true ? [] : [opts.network]));
  if (opts.tailscale === false) programArgs.push("--no-tailscale");
  if (opts.t3 === false) programArgs.push("--no-t3");
  if (opts.notify) programArgs.push("--notify");
  if (opts.dbPath) programArgs.push("--db", opts.dbPath);

  const envPath = [
    ...new Set([
      path.dirname(bunBin),
      path.join(home, ".bun", "bin"),
      path.join(home, ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]),
  ].join(":");

  const logPath = ownFile(boardDir, "board.log");
  const errPath = ownFile(boardDir, "board.err.log");

  const argsXml = programArgs.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");

  const plistContent = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(envPath)}</string>
    <key>HOME</key>
    <string>${xmlEscape(home)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(errPath)}</string>
</dict>
</plist>
`;

  for (const other of LABELS) {
    if (other === label) continue;
    if (!(await bootOut(other))) {
      return { ok: false, label, plist: targetPlist, logPath, error: `${other} is still running and couldn't be stopped.` };
    }
    rmSync(plistPath(other), { force: true });
  }
  writeFileSync(targetPlist, plistContent, "utf8");

  const uid = getUid();
  // Unload any prior instance cleanly and wait briefly for launchd teardown
  const bootedOut = await runLaunchctl(["bootout", `gui/${uid}/${label}`]);
  if (bootedOut.ok) {
    await Bun.sleep(400);
  }

  let boot = await runLaunchctl(["bootstrap", `gui/${uid}`, targetPlist]);
  for (let attempt = 0; !boot.ok && attempt < 4; attempt++) {
    await Bun.sleep(300);
    boot = await runLaunchctl(["bootstrap", `gui/${uid}`, targetPlist]);
  }
  if (!boot.ok) {
    // Fallback to kickstart if already registered
    const kick = await runLaunchctl(["kickstart", "-k", `gui/${uid}/${label}`]);
    if (!kick.ok) {
      return {
        ok: false,
        label,
        plist: targetPlist,
        logPath,
        error: boot.stderr || kick.stderr || "launchctl bootstrap failed",
      };
    }
  }

  return { ok: true, label, plist: targetPlist, logPath };
}

/** Under whichever name it is here. */
export async function uninstallLaunchdService(): Promise<{ ok: boolean; removed: Label[]; error?: string }> {
  if (!isMacOS()) {
    return { ok: false, removed: [], error: "launchd is only supported on macOS." };
  }
  const removed: Label[] = [];
  for (const { label } of await services()) {
    if (!(await bootOut(label))) return { ok: false, removed, error: `${label} couldn't be stopped.` };
    rmSync(plistPath(label), { force: true });
    removed.push(label);
  }
  return { ok: true, removed };
}

export async function restartLaunchdService(): Promise<{ ok: boolean; label?: Label; error?: string }> {
  if (!isMacOS()) {
    return { ok: false, error: "launchd is only supported on macOS." };
  }
  const here = await services();
  const label = (here.find((s) => s.running) ?? here.find((s) => s.installed))?.label;
  if (!label) {
    return { ok: false, error: "Service is not installed. Run `board service install`." };
  }
  const res = await runLaunchctl(["kickstart", "-k", `gui/${getUid()}/${label}`]);
  return res.ok ? { ok: true, label } : { ok: false, error: res.stderr || "kickstart failed" };
}

/** Where a service writes, as it was told when it was installed. */
function logOf(label: Label): string {
  const plist = existsSync(plistPath(label)) ? readFileSync(plistPath(label), "utf8") : "";
  return /<key>StandardOutPath<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? ownFile(boardHomeDir(), "board.log");
}

export async function runServiceCommand(
  sub: string | undefined,
  opts: InstallServiceOptions = {}
): Promise<void> {
  if (!isMacOS()) {
    console.error("Background service management via launchd is macOS-only.");
    process.exit(1);
  }

  switch (sub) {
    case "install": {
      const res = await installLaunchdService(opts);
      if (!res.ok) {
        console.error(`Failed to install launchd service: ${res.error}`);
        process.exit(1);
      }
      console.log(`${ansi.green("✓")} Installed and started ${ansi.bold(res.label)}`);
      console.log(`  ${ansi.dim("plist")} ${res.plist}`);
      console.log(`  ${ansi.dim("logs")}  ${res.logPath}`);
      if (opts.name) {
        console.log(`  ${ansi.dim("name")}  ${opts.name} (tsnet HTTPS on :443)`);
      } else if (opts.url) {
        console.log(`  ${ansi.dim("url")}   ${opts.url}`);
      }
      const note = homeNote();
      if (note) console.log(`  ${ansi.dim(note)}`);
      break;
    }

    case "uninstall": {
      const res = await uninstallLaunchdService();
      if (!res.ok) {
        console.error(`Failed to uninstall: ${res.error}`);
        process.exit(1);
      }
      console.log(`${ansi.green("✓")} Uninstalled ${ansi.bold(res.removed.join(" and ") || LABELS[0])}`);
      break;
    }

    case "restart": {
      const res = await restartLaunchdService();
      if (!res.ok) {
        console.error(`Failed to restart: ${res.error}`);
        process.exit(1);
      }
      console.log(`${ansi.green("✓")} Restarted ${ansi.bold(res.label!)}`);
      break;
    }

    case "status":
    default: {
      const here = await services();
      if (here.length === 0) {
        console.log(`${ansi.gray("○")} ${ansi.bold(LABELS[0])}  ${ansi.dim("not installed")}`);
      }
      for (const { label, installed, running, pid } of here) {
        console.log(
          `${running ? ansi.green("●") : ansi.gray("○")} ${ansi.bold(label)}  ${
            running ? `running ${pid ? ansi.dim(`(pid ${pid})`) : ""}` : ansi.dim(installed ? "installed, stopped" : "stopped")
          }`
        );
        if (installed) {
          console.log(`  ${ansi.dim("plist")} ${plistPath(label)}`);
          console.log(`  ${ansi.dim("logs")}  ${logOf(label)}`);
        }
      }
      const note = homeNote();
      if (note) console.log(`  ${ansi.dim(note)}`);
      break;
    }
  }
}

export async function promptYesNo(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  process.stdout.write(`  ${question} ${ansi.dim("[y/N]")} `);
  return new Promise<boolean>((resolve) => {
    const onData = (chunk: Buffer) => {
      const line = chunk.toString("utf8").trim().toLowerCase();
      process.stdin.off("data", onData);
      process.stdin.pause();
      resolve(line === "y" || line === "yes");
    };
    process.stdin.resume();
    process.stdin.on("data", onData);
  });
}
