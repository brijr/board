import { tailscaleBin } from "../shared/tailscale";

/**
 * Which machine is calling. Agents name their machine inconsistently ("mac",
 * "remote"), but the tailnet knows where a request came from.
 */
export interface Peer {
  /** First label of its MagicDNS name. */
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
    Self?: TailscaleNode;
    Peer?: Record<string, TailscaleNode>;
  };
  return peersIn(status);
}

/** What `tailscale status` lists, by address. */
export function peersIn(status: { Self?: TailscaleNode; Peer?: Record<string, TailscaleNode> }): Map<string, Peer> {
  const peers = new Map<string, Peer>();
  const domain = (node?: TailscaleNode) => node?.DNSName?.replace(/^[^.]*\.|\.$/g, "");
  const add = (node: TailscaleNode | undefined, self: boolean) => {
    const name = node?.DNSName?.split(".")[0];
    const elsewhere = domain(node) !== domain(status.Self);
    if (name) for (const ip of node.TailscaleIPs ?? []) peers.set(ip, { name, self, ...(elsewhere && { elsewhere }) });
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

  constructor(
    private read = readPeers,
    private retryMs = 60_000
  ) {}

  async find(ip: string | null): Promise<Peer | null> {
    if (!ip) return null;
    if (!this.peers.has(ip)) await this.lookAgain(this.retryMs);
    return this.peers.get(ip) ?? null;
  }

  /** Whether a short name leads to a machine on this tailnet. One of them can pass on to the board. */
  async hasNamed(name: string): Promise<boolean> {
    const named = () => [...this.peers.values()].some((peer) => peer.name === name && !peer.elsewhere);
    if (!named()) await this.lookAgain(Math.min(this.retryMs, SOON_MS));
    return named();
  }

  private async lookAgain(afterMs: number): Promise<void> {
    if (performance.now() - this.readAt <= afterMs) return;
    this.reading ??= this.read()
      .then(
        (peers) => void (this.peers = peers),
        () => {} // Tailscale isn't here; go by what the agent says
      )
      .finally(() => {
        this.readAt = performance.now();
        this.reading = null;
      });
    await this.reading;
  }
}
