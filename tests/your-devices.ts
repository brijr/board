import type { startBoardServer } from "../src/server";
import { letIn } from "../src/server/devices";
import { DEVICE_HEADER } from "../src/shared/devices";
import { peersIn, PeerLookup } from "../src/server/peers";

type Running = ReturnType<typeof startBoardServer>;

/** What a browser on this computer that the human confirmed sends along. */
export function yourBrowser(running: Running): Record<string, string> {
  const { key } = letIn(running.access.devices, "Mac, Safari", { node: "here", ip: "here", name: running.hub.hubHost }, "computer");
  return { origin: `http://127.0.0.1:${running.server.port}`, [DEVICE_HEADER]: key };
}

type Node = NonNullable<Parameters<typeof peersIn>[0]["Peer"]>[string];

export const YOU = 1;
export const PHONE = "100.64.0.9";
interface Tailnet {
  node: (id: string, name: string, OS: string, ip: string, extra?: Partial<Node>) => Node;
  nodes: Record<string, Node>;
  down: boolean;
  reads: number;
  peers: PeerLookup;
}

/** A tailnet with Board's computer, a laptop and a phone on it. Change `nodes`, or take it away with `down`. */
export function tailnet(more: Record<string, Node> = {}) {
  const node = (id: string, name: string, OS: string, ip: string, extra: Partial<Node> = {}): Node => ({
    ID: id, DNSName: `${name}.example.ts.net.`, OS, UserID: YOU, TailscaleIPs: [ip], ...extra,
  });
  const self = node("nStudio", "studio", "macOS", "100.64.0.1");
  const net: Tailnet = {
    node,
    nodes: { laptop: node("nLaptop", "laptop", "macOS", "100.64.0.2"), phone: node("nPhone", "iphone", "iOS", PHONE), ...more } as Record<string, Node>,
    down: false,
    reads: 0,
    peers: new PeerLookup(async () => {
      net.reads++;
      if (net.down) throw new Error("Tailscale is Stopped");
      return peersIn({ Self: self, Peer: net.nodes });
    }, 0),
  };
  return net;
}

/** Sent by somebody else on the tailnet, the way Board's own helper passes them on. */
export const from = (running: Running, ip: string): Record<string, string> => ({
  "x-forwarded-for": ip,
  "x-forwarded-proto": "https",
  "x-board-helper": running.helper.key,
});
