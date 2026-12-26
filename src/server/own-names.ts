/**
 * What this computer is called. Whoever runs a network can point any name at any address, also at the
 * localhost of a laptop on it. So under a name that isn't ours, a page is somebody else's.
 */
import { readFileSync } from "node:fs";
import os, { networkInterfaces } from "node:os";
import { isLoopback } from "../shared/addresses";
import { PeerLookup } from "./peers";

export class OwnNames {
  private given = new Set<string>();
  private found = new Set<string>();
  private readAt = -Infinity;
  private reading: Promise<void> | null = null;

  constructor(
    private peers = new PeerLookup(),
    private read = readNames,
    private retryMs = 5_000
  ) {}

  /** Adds one it was given on the tailnet, where the short form leads here too. */
  add(name: string): void {
    this.given.add(name).add(name.split(".")[0]!);
  }

  /** Looks again before it says no: names change, and Tailscale can start later than Board. */
  async has(name: string): Promise<boolean> {
    if (this.known(name)) return true;
    if (performance.now() - this.readAt > this.retryMs) {
      this.reading ??= this.read()
        .then((names) => void (this.found = new Set(names.map((n) => n.toLowerCase()))), () => {})
        .finally(() => {
          this.readAt = performance.now();
          this.reading = null;
        });
      await this.reading;
      if (this.known(name)) return true;
    }
    return !name.includes(".") && this.peers.hasNamed(name);
  }

  private known(name: string): boolean {
    if (this.given.has(name) || this.found.has(name)) return true;
    // Two computers with the same one get a number behind it
    const local = /^([^.]+?)(?:-\d+)?\.local$/.exec(name)?.[1];
    return local !== undefined && (this.found.has(local) || this.found.has(name.slice(0, -".local".length)));
  }
}

/** The names it was given here, on its own. */
export async function readNames(): Promise<string[]> {
  const names = [...(await ownName()), ...inHostsFile()];
  return names.filter(Boolean);
}

/** Not a name that a Mac took over from the network it is on, which is what `hostname` can say. */
async function ownName(): Promise<string[]> {
  if (process.platform === "darwin") {
    const said = await Promise.all(["LocalHostName", "HostName"].map(async (kind) => {
      const proc = Bun.spawn(["/usr/sbin/scutil", "--get", kind], { stdout: "pipe", stderr: "ignore", timeout: 5_000 });
      const name = (await new Response(proc.stdout).text()).trim();
      return (await proc.exited) === 0 ? name : "";
    }));
    return said.flatMap((name) => [name, name.split(".")[0]!]);
  }
  return [os.hostname(), os.hostname().split(".")[0]!];
}

function inHostsFile(): string[] {
  if (process.platform === "win32") return [];
  let file: string;
  try {
    file = readFileSync("/etc/hosts", "utf8");
  } catch {
    return [];
  }
  return namesOfThis(file, Object.values(networkInterfaces()).flatMap((all) => (all ?? []).map(({ address }) => address)));
}

/** The names in a hosts file that lead to this computer. */
export const namesOfThis = (file: string, own: string[]): string[] =>
  file.split("\n").flatMap((line) => {
    const [ip = "", ...names] = line.replace(/#.*/, "").trim().split(/\s+/);
    return isLoopback(ip) || own.includes(ip) ? names : [];
  });
