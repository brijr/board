import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppleKey } from "../shared/apple";
import type { NetworkOptions } from "../server/network";
import { RELAY, relayAddress } from "../server/relay";
import type { ScopedListenerConfig } from "../server/scope";
import { boardHomeDir, setting } from "../shared/home";

export interface BoardClientConfig {
  url?: string;
  servicePrompted?: boolean;
  /** Optional isolated secondary listeners (e.g. board-work) started alongside the main hub. */
  scopes?: ScopedListenerConfig[];
  /** For notifications in the iPhone app: where Apple's .p8 key is, and the team it belongs to. */
  apple?: { key: string; team: string };
  /**
   * The service that sends to the iPhone app from TestFlight: false to never use it, or the address of
   * another one. Left out, it is Board's own, unless `apple` is set.
   */
  relay?: boolean | string;
  /** The key that `url` asks for, when it isn't on this computer or the tailnet. */
  key?: string;
  /** What this machine joined `url` with. Good for its T3 threads only, so agents here can't use it. */
  machine?: { name: string; key: string };
  /** There when the board here is open to other private networks. */
  network?: NetworkOptions;
}

export function configPath(): string {
  return path.join(boardHomeDir(), "config.json");
}

const REPAIR = "Repair it or move it away, then try again.";

function readConfig(): { config: BoardClientConfig; trouble: string | null } {
  const file = configPath();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return { config: {}, trouble: code === "ENOENT" ? null : `${file} can't be read (${code}).` };
  }
  try {
    const config: unknown = JSON.parse(text);
    if (typeof config === "object" && config !== null && !Array.isArray(config)) return { config, trouble: null };
  } catch {
    // Said below
  }
  return { config: {}, trouble: `${file} is damaged: it isn't valid JSON.` };
}

export const loadConfig = (): BoardClientConfig => readConfig().config;

/** What is wrong with the config that is there, so nobody can tell what it says. Null when all is well, or without one. */
export const configTrouble = (): string | null => readConfig().trouble;

/** For a command that changes it, which stops here when there is one that can't be read. */
export function configToChange(): BoardClientConfig {
  const { config, trouble } = readConfig();
  if (!trouble) return config;
  console.error(`${trouble} ${REPAIR}`);
  process.exit(1);
}

/** Never over one that can't be read: whoever repairs it still wants what is in there. */
export function saveConfig(next: BoardClientConfig): void {
  const trouble = configTrouble();
  if (trouble) throw new Error(`${trouble} ${REPAIR}`);
  const dir = boardHomeDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(configPath(), JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  // The mode above is only for a new file
  if (next.key || next.machine) chmodSync(configPath(), 0o600);
}

/** Apple names the file after the key: AuthKey_ABC123DEFG.p8. Says so and goes on without when it can't be used. */
export function loadAppleKey({ apple } = loadConfig()): AppleKey | undefined {
  if (!apple) return;
  const file = path.resolve(boardHomeDir(), String(apple.key).replace(/^~(?=\/)/, os.homedir()));
  const keyId = /^AuthKey_([A-Z0-9]{10})\.p8$/.exec(path.basename(file))?.[1];
  try {
    if (!keyId) throw new Error("its name must be as Apple gave it, AuthKey_….p8");
    if (!/^[A-Z0-9]{10}$/.test(apple.team)) throw new Error("`team` must be the 10 characters of your team ID");
    return { key: readFileSync(file, "utf8"), keyId, team: apple.team };
  } catch (err) {
    console.error(`Can't use the Apple key at ${file}: ${err instanceof Error ? err.message : err}`);
  }
}

/** Left out by somebody with their own key, nothing goes there: not even when that key can't be used. */
export function relayFrom(config?: Pick<BoardClientConfig, "relay" | "apple">): string | undefined {
  // Whether there is a key can't be told
  if (!config && configTrouble()) return;
  const { relay, apple } = config ?? loadConfig();
  if (relay === true || (relay === undefined && !apple)) return RELAY;
  if (!relay) return;
  const address = relayAddress(String(relay));
  if (!address) console.error(`Can't send notifications through "${relay}": it must be an address with https.`);
  return address ?? undefined;
}

export function resolveHubUrl(flagUrl?: string): string {
  const raw =
    flagUrl ||
    setting("URL") ||
    loadConfig().url ||
    "http://127.0.0.1:3333";
  return raw.replace(/\/$/, "");
}

export async function inferGitContext(): Promise<{ repo: string | null; branch: string | null }> {
  try {
    const topProc = Bun.spawn(["git", "rev-parse", "--show-toplevel"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const topText = (await new Response(topProc.stdout).text()).trim();
    const topExit = await topProc.exited;
    if (topExit !== 0 || !topText) return { repo: null, branch: null };

    const branchProc = Bun.spawn(["git", "rev-parse", "--abbrev-ref", "HEAD"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const branchText = (await new Response(branchProc.stdout).text()).trim();
    const branchExit = await branchProc.exited;

    return {
      repo: path.basename(topText),
      branch: branchExit === 0 && branchText ? branchText : null,
    };
  } catch {
    return { repo: null, branch: null };
  }
}
