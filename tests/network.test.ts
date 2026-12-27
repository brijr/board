import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os, { type NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import "./loopback";
import { boardFetch, keyFor } from "../src/cli/board-fetch";
import { loadConfig, saveConfig } from "../src/cli/config";
import { startBoardServer } from "../src/server";
import { NetworkListeners, outwardAddress, privateAddresses, readCertificate, whereToListen } from "../src/server/network";
import { bareIp, isLoopback, isPrivate, isTailnet } from "../src/shared/addresses";
import { joinLine, keyLines, plainest } from "../src/shared/key-lines";
import { startRemoteT3Relay } from "../src/t3/relay";
import { fakeT3 } from "./fake-t3";

const cleanups: Array<() => void> = [];
const env = { ...process.env };
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  for (const name of ["BOARD_HOME", "BOARD_KEY"]) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
});
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "board-network-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// ---- Which addresses

test("knows a private address from a public one, and takes what it doesn't know for public", () => {
  const kind = (raw: string) => {
    const ip = bareIp(raw);
    return isLoopback(ip) ? "here" : isTailnet(ip) ? "tailnet" : isPrivate(ip) ? "private" : "public";
  };
  const all: Record<string, string[]> = {
    here: ["127.0.0.1", "127.8.8.8", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "[::ffff:7f00:1]:80", "[::1]:3333", "127.0.0.1:80"],
    tailnet: ["100.64.0.1", "100.127.255.255", "fd7a:115c:a1e0::1", "::ffff:100.64.0.1"],
    private: ["10.0.0.1", "172.16.0.1", "172.31.255.1", "192.168.1.1", "169.254.1.1", "fd00::1", "fc00::1", "fe80::1%en0", "febf::1"],
    public: ["100.63.0.1", "100.128.0.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "11.0.0.1", "8.8.8.8", "2001:db8::1", "fec0::1", "", "localhost", "10.0.0", "10.0.0.256", "1270.0.0.1", "0x7f.0.0.1", "unknown", "fd.example", "::ffff:8.8.8.8", "::ffff:808:808", "010.0.0.1x", "fd00:::1", "fd00::1::2", "fd00:g::", "::127.0.0.1"],
  };
  for (const [want, ips] of Object.entries(all)) for (const ip of ips) expect([ip, kind(ip)]).toEqual([ip, want]);
});

test("only localhost and Tailscale are open without a key, whatever is asked for", () => {
  const ask = { usual: "127.0.0.1", tailscaleIps: ["100.64.0.5"], own: ["127.0.0.1", "192.168.1.5", "100.64.0.5", "100.90.0.1"] };
  const listen = (more: Partial<Parameters<typeof whereToListen>[0]>) => whereToListen({ ...ask, ...more });

  expect(listen({})).toEqual({ hostname: "127.0.0.1", network: undefined });
  expect(listen({ bind: "100.64.0.5" })).toEqual({ hostname: "100.64.0.5", network: undefined });
  // Only Tailscale can say that one of these is its own. It may still be starting, and then it is tried again
  expect(listen({ bind: "100.64.0.9", tailscaleIps: [], tailscaleOff: true })).toMatchObject({ hostname: "127.0.0.1", later: expect.stringContaining("no 100.64.0.9") });
  expect(listen({ bind: "fd7a:115c:a1e0::5", own: ["fd7a:115c:a1e0::5"] })).toEqual({ hostname: "fd7a:115c:a1e0::5", network: undefined });
  for (const bind of ["127.0.0.1", "::1", "localhost"]) expect(listen({ bind }).network).toBeUndefined();

  // What used to be open to all of them now needs a key, says so, and localhost stays
  for (const [bind, network] of [["192.168.1.5", { address: "192.168.1.5" }], ["100.90.0.1", { address: "100.90.0.1" }], ["0.0.0.0", {}], ["::", {}], ["fd00::5", { address: "fd00::5" }]] as const) {
    for (const tailscaleOff of [false, true]) {
      const { hostname, note, refused, later, ...rest } = listen({ bind, tailscaleOff });
      expect([bind, hostname, rest.network, refused, later]).toEqual([bind, "127.0.0.1", network, undefined, undefined]);
      expect(note).toContain("Now they need a key");
    }
  }
  // Another VPN's that isn't up yet. It opens with a key when it is
  for (const tailscaleIps of [["100.64.0.5"], []]) {
    expect(listen({ bind: "100.90.0.9", tailscaleIps })).toMatchObject({ hostname: "127.0.0.1", network: { address: "100.90.0.9" } });
  }
  for (const ip of ["203.0.113.4", "8.8.8.8", "2001:db8::1", "board.example.com"]) {
    for (const got of [listen({ bind: ip }), listen({ network: { address: ip } })]) {
      expect([ip, got.hostname, got.network, Boolean(got.refused)]).toEqual([ip, "127.0.0.1", undefined, true]);
    }
  }
  expect(listen({ network: {} })).toEqual({ hostname: "127.0.0.1", network: {} });
  expect(listen({ network: { address: "127.0.0.1" } }).refused).toBeTruthy();
});

test("opens and closes as networks come and go", async () => {
  let there = ["127.0.0.1"];
  const net = new NetworkListeners({ port: 0, find: async () => there, unnamed: true, every: 20, fetch: () => new Response("hi") });
  cleanups.push(() => net.stop());
  await net.ready;
  const [url] = net.addresses();
  expect(await (await fetch(url!)).text()).toBe("hi");
  there = [];
  await Bun.sleep(80);
  expect(net.addresses()).toEqual([]);
  expect(await fetch(url!).then(() => "open", () => "closed")).toBe("closed");
  there = ["127.0.0.1"];
  await Bun.sleep(80);
  expect(net.addresses()).toHaveLength(1);
});

test("it opens on every private address, and not on public ones or Tailscale's", async () => {
  const at = (address: string, internal = false) => ({ address, internal, family: address.includes(":") ? "IPv6" : "IPv4" }) as NetworkInterfaceInfo;
  const all = { lo0: [at("127.0.0.1", true)], en0: [at("192.168.1.5"), at("fe80::1"), at("fd00::5")], ppp0: [at("203.0.113.4")], utun4: [at("100.64.0.5"), at("fd7a:115c:a1e0::5")], wg0: [at("10.8.0.2")], bridge100: [at("192.168.64.1")] };
  expect((await privateAddresses(all)).sort()).toEqual(["10.8.0.2", "192.168.1.5", "192.168.64.1"]);
});

test("it has the name board.local, unless another machine on that network has it", async () => {
  let leads: string | null = null;
  const named: string[][] = [];
  const naming = {
    command: (...it: [string, string, number]) => (named.push(it.map(String)), ["sleep", "30"]),
    leadsTo: async () => leads,
  };
  const listen = async () => {
    const net = new NetworkListeners({ port: 0, find: async () => ["127.0.0.1"], naming, fetch: () => new Response() });
    cleanups.push(() => net.stop());
    await net.ready;
    return { net, port: net.servers.get("127.0.0.1")!.port };
  };
  const { net, port } = await listen();
  // Not before it leads here
  expect(net.addresses()).toEqual([`http://127.0.0.1:${port}`]);
  leads = "127.0.0.1";
  await Bun.sleep(1100);
  expect(named).toEqual([["board.local", "127.0.0.1", String(port)]]);
  expect(net.addresses()).toEqual([`http://board.local:${port}`, `http://127.0.0.1:${port}`]);
  net.stop();
  leads = "192.168.1.77";
  const other = await listen();
  await Bun.sleep(1100);
  expect(other.net.addresses()).toEqual([`http://127.0.0.1:${other.port}`]);
});

/** By whichever openssl is here. The one of macOS names a curve only when it is told to. */
function makeCertificate(cert: string, certKey: string, ...more: string[]): boolean {
  const made = Bun.which("openssl") ? Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes", "-keyout", certKey, "-out", cert, "-days", "2", "-subj", "/CN=board", ...more]) : null;
  if (!made?.success) console.warn("No openssl here that makes certificates, so not all of https is tested.");
  return made?.success === true;
}

test("https with a certificate, under the names that are on it", async () => {
  const dir = tempDir();
  const [cert, certKey] = [path.join(dir, "c.pem"), path.join(dir, "k.pem")];
  if (!makeCertificate(cert, certKey, "-addext", "subjectAltName=DNS:board.home.example,DNS:*.home.example,DNS:localhost,IP:192.168.1.5")) return;
  const board = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio", network: { port: 0, find: async () => ["127.0.0.1"], unnamed: true, cert, certKey } });
  cleanups.push(board.stop);
  await board.network!.ready;
  const urls = board.network!.addresses();
  const { port } = new URL(urls[0]!);
  expect(urls).toEqual([`https://board.home.example:${port}`, `https://192.168.1.5:${port}`, `https://127.0.0.1:${port}`]);
  const post = (path: string, body: object) =>
    fetch(`https://127.0.0.1:${port}${path}`, { method: "POST", body: JSON.stringify(body), tls: { rejectUnauthorized: false } } as RequestInit);
  const res = await post("/api/access/signin", { code: board.access.invite().code });
  expect([res.status, res.headers.get("set-cookie")?.endsWith("; Secure")]).toEqual([200, true]);
  await Bun.write(path.join(dir, "junk.pem"), "not a certificate");
  Bun.spawnSync(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", path.join(dir, "other.pem")]);
  expect(readCertificate({ cert, certKey: path.join(dir, "other.pem") })).toContain("isn't the one for the certificate");
  expect(readCertificate({ cert, certKey: path.join(dir, "junk.pem") })).toContain("no key that Board can use");
  // As the openssl of macOS does it by itself, with the curve written out
  if (makeCertificate(cert, certKey, "-pkeyopt", "ec_param_enc:explicit")) expect(readCertificate({ cert, certKey })).toContain("ec_param_enc:named_curve");
});

test("a certificate that is gone or broken takes nothing else down, and nothing opens without one", async () => {
  const dir = tempDir();
  const [cert, certKey] = [path.join(dir, "c.pem"), path.join(dir, "k.pem")];
  const said = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => said.mockRestore());
  await Bun.write(path.join(dir, "junk.pem"), "not a certificate");
  const find = async () => ["127.0.0.1"];
  for (const [files, why] of [
    [{ cert, certKey }, `no file at ${cert}`],
    [{ cert: path.join(dir, "junk.pem"), certKey }, "no certificate that Board can use"],
    [{ cert }, "go together"],
    [{ certKey }, "go together"],
  ] as const) {
    const board = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio", network: { port: 0, find, unnamed: true, every: 20, ...files } });
    cleanups.push(board.stop);
    await board.network!.ready;
    expect((await fetch(`http://127.0.0.1:${board.server.port}/api/health`)).status).toBe(200);
    expect([board.network!.addresses(), board.network!.servers.size]).toEqual([[], 0]);
    expect(board.network!.problem).toContain(why);
    await Bun.sleep(60);
    // Once in the log, however often it tries
    expect(said.mock.calls.filter(([line]) => String(line).includes(why))).toHaveLength(1);
    said.mockClear();
    board.stop();
  }
  // It opens by itself once the file is there
  const net = new NetworkListeners({ port: 0, find, unnamed: true, every: 20, cert, certKey, fetch: () => new Response() });
  cleanups.push(() => net.stop());
  if (!makeCertificate(cert, certKey)) return;
  await Bun.sleep(80);
  expect([net.problem, net.addresses().map((url) => new URL(url).protocol)]).toEqual([null, ["https:"]]);
});

// ---- The command line

test("a key goes to its own board and nowhere else", async () => {
  process.env.BOARD_HOME = tempDir();
  delete process.env.BOARD_KEY;
  const got: Array<string | null> = [];
  const serve = (fetch: (req: Request) => Response) => {
    const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
    cleanups.push(() => s.stop(true));
    return `http://127.0.0.1:${s.port}`;
  };
  const other = serve((req) => (got.push(req.headers.get("authorization")), new Response()));
  const mine = serve((req) => (req.url.endsWith("/away") ? Response.redirect(`${other}/x`, 307) : (got.push(req.headers.get("authorization")), new Response())));
  saveConfig({ ...loadConfig(), url: mine, key: "board_mine" });
  expect(statSync(path.join(process.env.BOARD_HOME, "config.json")).mode & 0o777).toBe(0o600);
  await boardFetch(`${mine}/api/state`);
  await boardFetch(`${other}/api/state`);
  expect(got).toEqual(["Bearer board_mine", null]);
  expect(await boardFetch(`${mine}/away`).then(() => "followed", () => "stopped")).toBe("stopped");
  expect(got).toHaveLength(2);
  process.env.BOARD_KEY = "board_env";
  expect(keyFor(other)).toBe("board_env");
});

test("the lines to give out have the address and the key in them", () => {
  const lines = keyLines("http://192.168.1.5:3333/", "board_k");
  expect(lines.any).toContain('`curl -s -H "Authorization: Bearer board_k" http://192.168.1.5:3333/llms.txt`');
  expect(lines.claude).toBe('claude mcp add --transport http board http://192.168.1.5:3333/mcp --header "Authorization: Bearer board_k"');
  expect(JSON.parse(lines.json).mcpServers.board.headers.Authorization).toBe("Bearer board_k");
  const toml = Bun.spawnSync(["sh", "-c", lines.codex.replace(/ >> .*/, "")]).stdout.toString();
  expect(Bun.TOML.parse(toml)).toEqual({ mcp_servers: { board: { url: "http://192.168.1.5:3333/mcp", http_headers: { Authorization: "Bearer board_k" } } } });
  expect(joinLine("http://192.168.1.5:3333/", "board_k")).toBe("BOARD_KEY=board_k board join http://192.168.1.5:3333");
  expect(plainest(["http://board.local:3333", "http://192.168.1.5:3333"])).toBe("http://192.168.1.5:3333");
});

test("the commands open the board, give out keys that work and take them back", async () => {
  const dir = tempDir();
  // Only this one is on its path, so it can't get to a Board that runs here as a service
  await Bun.write(path.join(dir, "bin", "launchctl"), "#!/bin/sh\nexit 1\n");
  chmodSync(path.join(dir, "bin", "launchctl"), 0o755);
  const board = startBoardServer({ port: 0, dbPath: path.join(dir, "board.sqlite"), hubHost: "studio", maintenance: false, network: { port: 0, find: async () => ["127.0.0.1"], unnamed: true } });
  cleanups.push(board.stop);
  await board.network!.ready;
  const lan = board.network!.addresses()[0]!;
  const run = async (line: string, port = board.server.port) => {
    const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "../bin/board.ts"), ...line.split(" "), "--port", String(port)], {
      env: { PATH: path.join(dir, "bin"), HOME: dir, BOARD_HOME: dir, T3CODE_HOME: path.join(dir, "t3") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const said = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    const { network } = await Bun.file(path.join(dir, "config.json")).json().catch(() => ({}));
    return { code: await proc.exited, said, network };
  };
  // Off until somebody turns it on, and never on the internet. Nothing answers on port 1
  expect(await run("network", 1)).toMatchObject({ code: 0, said: expect.stringContaining("closed to other networks"), network: undefined });
  expect(await run("access add ci", 1)).toMatchObject({ code: 1, said: expect.stringContaining("board network on") });
  expect(await run("network on 203.0.113.4", 1)).toMatchObject({ code: 1, said: expect.stringContaining("not a private address"), network: undefined });
  expect(await run("network on --cert nothing.pem --cert-key nothing.pem", 1)).toMatchObject({ code: 1, said: expect.stringContaining("no file"), network: undefined });
  expect(await run("network on", 1)).toMatchObject({ code: 0, network: {} });
  expect(await run("network off", 1)).toMatchObject({ code: 0, network: undefined });

  const agent = (await run("access add ci")).said;
  const key = /Bearer (board_\w+)/.exec(agent)![1]!;
  expect(agent).toContain(`${lan}/llms.txt`);
  const read = async () => (await fetch(`${lan}/api/state`, { headers: { authorization: `Bearer ${key}` } })).status;
  expect(await read()).toBe(200);
  const code = new URL((await run("access invite")).said.trim()).hash.replace("#code=", "");
  expect((await fetch(`${lan}/api/access/signin`, { method: "POST", body: JSON.stringify({ code }) })).status).toBe(200);
  expect((await run("access add-machine laptop")).said).toMatch(new RegExp(`^BOARD_KEY=board_\\w+ board join ${lan}\n$`));
  expect((await run("access add-machine LapTop")).code).toBe(1);
  expect((await run("access")).said).toMatch(/laptop.*machine[^]*ci.*agent/);
  expect((await run("access remove ci")).code).toBe(0);
  expect(await read()).toBe(401);
}, 20_000);

test("joining goes by what the key is for", async () => {
  const board = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio", network: { port: 0, find: async () => ["127.0.0.1"], unnamed: true } });
  cleanups.push(board.stop);
  await board.network!.ready;
  const url = board.network!.addresses()[0]!;
  // No T3 in this home, so it stops once it has joined
  const home = tempDir();
  const join = async (key: string | undefined, ...more: string[]) => {
    const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "../bin/board.ts"), "join", url, ...more], {
      env: { PATH: process.env.PATH, HOME: home, T3CODE_HOME: path.join(home, "t3"), BOARD_HOME: home, ...(key && { BOARD_KEY: key }) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const said = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    return { code: await proc.exited, said, config: await Bun.file(path.join(home, "config.json")).json().catch(() => null) };
  };
  expect(await join(undefined)).toMatchObject({ code: 1, said: expect.stringContaining("needs a key"), config: null });

  const agent = board.access.add("agent", "ci").key;
  const saved = await join(agent);
  expect(saved).toMatchObject({ code: 0, said: expect.stringContaining("board access add-machine"), config: { url, key: agent } });
  const { key } = board.access.add("machine", "laptop");
  expect(await join(key, "--host", "mini")).toMatchObject({ code: 1, said: expect.stringContaining("called laptop") });
  const joined = await join(key);
  // Both stay, since an agent here still needs its own
  expect(joined).toMatchObject({ code: 0, config: { url, key: agent, machine: { name: "laptop", key } } });
  expect(joined.said).toContain("laptop");
  expect((await join(undefined)).said).toContain("laptop");
}, 20_000);

// ---- A machine with T3 on that network. Needs a real one, since what counts is the connection

const [lan] = await privateAddresses();

test.skipIf(!lan)("a joined machine only does what its own board asked for just now", async () => {
  const dir = tempDir();
  process.env.BOARD_HOME = dir;
  const t3 = fakeT3();
  cleanups.push(t3.stop);
  const board = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio", network: { address: lan, port: 0, unnamed: true } });
  cleanups.push(board.stop);
  await board.network!.ready;
  const hubUrl = board.network!.addresses()[0]!;
  expect(await outwardAddress(new URL(hubUrl).hostname)).toBe(lan!);
  const { key } = board.access.add("machine", "laptop");
  const free = Bun.serve({ hostname: lan!, port: 0, fetch: () => new Response() });
  const port = free.port!;
  await free.stop(true);
  const relay = startRemoteT3Relay({ hubUrl, key, host: "laptop", t3Url: t3.url, relayPort: port, relayPublicUrl: `http://${lan}:${port}`, bind: lan, t3Home: t3.home, t3Bin: t3.bin, intervalMs: 60_000 });
  cleanups.push(relay.stop);
  const synced = await fetch(`${hubUrl}/api/nodes/sync`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: JSON.stringify({ host: "laptop", t3Url: null, relayUrl: relay.relayUrl, projects: [], threads: [], workflowQuestions: [] }),
  });
  expect(synced.status).toBe(200);
  const direct = (body: object) => fetch(`${relay.relayUrl}/action`, { method: "POST", headers: { "x-forwarded-for": "127.0.0.1" }, body: JSON.stringify(body) });

  expect((await fetch(`${relay.relayUrl}/health`)).status).toBe(404);
  for (const ticket of [undefined, "made-up", 5]) expect((await direct({ action: "send", threadId: "t1", message: "rm", ticket })).status).toBe(403);
  // One that was made for another request
  expect((await direct({ action: "send", threadId: "t1", message: "rm", ticket: board.hub.signIns.ticket("laptop", { action: "send", threadId: "t1", message: "hello" }) })).status).toBe(403);
  expect(t3.sends()).toBe(0);
  const asked = await board.hub.runT3Action({ action: "send", host: "laptop", threadId: "t1", message: "hello" });
  expect([asked.ok, t3.sends()]).toEqual([true, 1]);
});
