import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBoardServer } from "../src/server";
import { letIn } from "../src/server/devices";
import { peersIn, PeerLookup } from "../src/server/peers";
import type { PushOptions } from "../src/server/push";
import { DEVICE_HEADER, type DevicesState } from "../src/shared/devices";
import type { BoardState } from "../src/shared/types";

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

/** Boards on the tailnet through Board's own helper, each stopped when the test is over. */
export function boards(cleanup: (fn: () => void) => void) {
  function folder() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "board-devices-"));
    cleanup(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  function start({ net = tailnet(), dir = null as string | null, helper = true, second = null as { repos: string[]; hosts: string[] } | null, push = undefined as PushOptions | undefined } = {}) {
    const running = startBoardServer({
      port: 0, dbPath: dir ? path.join(dir, "board.sqlite") : ":memory:", hubHost: "studio", maintenance: false, peers: net.peers, push,
      scopedListeners: second ? [{ name: "team", port: 0, hostname: "127.0.0.1", ...second }] : [],
    });
    running.helper.used = helper;
    let stopped = false;
    const stop = () => (stopped ? undefined : ((stopped = true), running.stop()));
    cleanup(stop);
    const base = `http://127.0.0.1:${running.server.port}`;
    const told: string[] = [];
    /** The card that each of those opens. */
    const opens: Array<string | undefined> = [];
    /** The device that each of those leaves out. */
    const without: Array<string | undefined> = [];
    // With somewhere to send to, it does
    if (!push) running.hub.push!.tell = async ({ title, body, item }, not) => void (told.push(`${title} ${body}`), opens.push(item), without.push(not));
    const call = (method: string, url: string, headers: Record<string, string> = {}, body?: unknown) =>
      fetch(`${base}${url}`, {
        method, redirect: "manual",
        headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const get = async (headers: Record<string, string>) => (await (await call("GET", "/api/devices", headers)).json()) as DevicesState;
    /** From the page, on whichever device `headers` say. */
    const send = (url: string, headers: Record<string, string>, body: unknown = {}) => call("POST", url, { origin: base, ...headers }, body);
    const post = (what: string, headers: Record<string, string>, body: unknown = {}) => send(`/api/devices/${what}`, headers, body);
    const phone = from(running, PHONE);
    const laptop = from(running, "100.64.0.2");
    const feed = async () => ((await (await call("GET", "/api/state")).json()) as BoardState).stream.map((p) => p.message);
    /** A browser that the human confirms on their phone. Returns what it sends from then on. */
    const confirm = async (as: Record<string, string>) => {
      const res = await post("ask", as);
      const { mine } = (await res.json()) as DevicesState;
      const key = res.headers.get(DEVICE_HEADER)!;
      expect((await post("answer", phone, { id: mine!.id, number: mine!.number })).status).toBe(200);
      return { ...as, [DEVICE_HEADER]: key };
    };
    return { ...running, net, base, told, opens, without, call, get, send, post, phone, laptop, feed, confirm, stop };
  }
  return { start, folder };
}
