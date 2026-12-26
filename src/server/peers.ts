import { tailscaleBin } from "../shared/tailscale";

/**
 * Which machine is calling. Agents name their machine inconsistently ("mac",
 * "remote"), but the tailnet knows where a request came from.
 */
export interface Peer {
  /** First label of its MagicDNS name. Empty on a tailnet without them. */
  name: string;
  self: boolean;
  /** On somebody else's tailnet, so the short name alone leads elsewhere or nowhere. */
  elsewhere?: boolean;
}

const isLoopback = (ip: string) => ip === "::1" || ip.startsWith("127.");
const isTailnet = (ip: string) =>
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) || ip.startsWith("fd7a:115c:a1e0:");

/** The caller's tailnet address, or null when it isn't known to be one. */
export function callerIp(req: Request, socketIp: string | undefined): string | null {
  let ip = socketIp?.replace(/^::ffff:/, "") ?? "";
  // Only our own proxy (board-tsnet or tailscale serve) connects from here. It appends the real caller.
  if (isLoopback(ip)) ip = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
  return isTailnet(ip) ? ip : null;
}

async function readPeers(): Promise<Map<string, Peer>> {
  const proc = Bun.spawn([tailscaleBin(), "status", "--json"], {
    stdout: "pipe",
    stderr: "ignore",
    timeout: 5_000,
  });
  const status = JSON.parse(await new Response(proc.stdout).text()) as {
    BackendState?: string;
    Self?: TailscaleNode;
    Peer?: Record<string, TailscaleNode>;
  };
  // Its list is only whole while it is connected
  if (status.BackendState !== "Running") throw new Error(`Tailscale is ${status.BackendState}`);
  return peersIn(status);
}

/** What `tailscale status` lists, by address. */
export function peersIn(status: { Self?: TailscaleNode; Peer?: Record<string, TailscaleNode> }): Map<string, Peer> {
  const peers = new Map<string, Peer>();
  const domain = (node?: TailscaleNode) => node?.DNSName?.replace(/^[^.]*\.|\.$/g, "");
  const add = (node: TailscaleNode | undefined, self: boolean) => {
    const name = node?.DNSName?.split(".")[0] ?? "";
    const elsewhere = domain(node) !== domain(status.Self);
    for (const ip of node?.TailscaleIPs ?? []) peers.set(ip, { name, self, ...(elsewhere && { elsewhere }) });
  };
  add(status.Self, true);
  for (const node of Object.values(status.Peer ?? {})) add(node, false);
  return peers;
}

/** When somebody would be kept out, a list that is older than this isn't good enough. */
const SOON_MS = 5_000;

interface TailscaleNode {
  DNSName?: string;
  TailscaleIPs?: string[] | null;
}

export class PeerLookup {
  private peers = new Map<string, Peer>();
  private readAt = -Infinity;
  private reading: Promise<void> | null = null;
  /** Whether Tailscale answered the last time it was asked. */
  private answered = false;

  constructor(
    private read = readPeers,
    private retryMs = 60_000
  ) {}

  async find(ip: string | null): Promise<Peer | null> {
    if (!ip) return null;
    if (!this.peers.has(ip)) await this.lookAgain(this.retryMs);
    const peer = this.peers.get(ip);
    return peer?.name ? peer : null;
  }

  /**
   * Whether an address in Tailscale's range is on this tailnet. Other private networks use the range too,
   * and only Tailscale can tell them apart. While it doesn't answer, everyone in the range counts.
   */
  async isOnTailnet(ip: string): Promise<boolean> {
    if (!this.answered || !this.peers.has(ip)) await this.lookAgain(Math.min(this.retryMs, SOON_MS));
    return !this.answered || this.peers.has(ip);
  }

  /** Whether a short name leads to a machine on this tailnet. One of them can pass on to the board. */
  async hasNamed(name: string): Promise<boolean> {
    const named = () => name !== "" && [...this.peers.values()].some((peer) => peer.name === name && !peer.elsewhere);
    if (!named()) await this.lookAgain(Math.min(this.retryMs, SOON_MS));
    return named();
  }

  private async lookAgain(afterMs: number): Promise<void> {
    if (performance.now() - this.readAt <= afterMs) return;
    this.reading ??= this.read()
      .then(
        (peers) => {
          this.peers = peers;
          this.answered = peers.size > 0;
        },
        () => void (this.answered = false) // It isn't here; go by what the agent says
      )
      .finally(() => {
        this.readAt = performance.now();
        this.reading = null;
      });
    await this.reading;
  }
}
