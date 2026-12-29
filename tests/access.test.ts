import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import dns from "node:dns/promises";
import { connect } from "node:net";
import os, { networkInterfaces } from "node:os";
import path from "node:path";
import "./loopback";
import { ACCESS_FILE, startBoardServer } from "../src/server";
import { Access, Guesses } from "../src/server/access";
import { callerAddresses, Guard, type GuardOptions, keyMay, type Server } from "../src/server/guard";
import type { BoardHub } from "../src/server/hub";
import { runDailyMaintenance } from "../src/server/maintenance";
import { namesOfThis, OwnNames } from "../src/server/own-names";
import { type Peer, PeerLookup, peersFrom, peersIn } from "../src/server/peers";
import { sendWebhook, type WebhookPayload } from "../src/server/webhook";
import type { AccessState } from "../src/shared/access";
import type { BoardState, Post, PostAnswer } from "../src/shared/types";
import { STATE_CACHE_KEY } from "../src/web/stateCache";
import { png } from "./png";
import { yourBrowser } from "./your-devices";

const cleanups: Array<() => void> = [];
afterEach(() => {
  setSystemTime();
  while (cleanups.length > 0) cleanups.pop()!();
});

const SECRET = "nobody-else-may-read-this";
const root = path.join(import.meta.dir, "..");

/** What Tailscale would say here. */
const tailnet = () => {
  const node = (name: string, ...TailscaleIPs: string[]) => ({ DNSName: `${name}.`, TailscaleIPs });
  return peersIn({
    Self: node("studio.example.ts.net", "100.64.0.1", "fd7a:115c:a1e0::1"),
    Peer: { a: node("bodo.example.ts.net", "100.64.0.2", "fd7a:115c:a1e0::5"), b: node("us-nyc-wg-301.mullvad.ts.net", "100.64.0.3") },
  });
};

/** A board on this computer that is also open to another network. Here that is a second port, where nobody is at home. */
async function open(file = false) {
  // Web hooks have made-up addresses, so no name server is asked about them
  names({});
  const dir = mkdtempSync(path.join(os.tmpdir(), "board-access-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const webDir = path.join(dir, "web");
  await Bun.write(path.join(webDir, "index.html"), `<!doctype html><title>Board</title>${SECRET}`);
  const peers = new PeerLookup(async () => tailnet());
  const running = startBoardServer({
    port: 0,
    dbPath: file ? path.join(dir, "board.sqlite") : ":memory:",
    hubHost: "studio",
    maintenance: false,
    webDir,
    network: { port: 0, find: async () => ["127.0.0.1"], unnamed: true },
    peers,
    names: new OwnNames(peers, async () => ["Office-Mac"]),
  });
  cleanups.push(running.stop);
  await running.network!.ready;
  const home = `http://127.0.0.1:${running.server.port}`;
  running.hub.setBoardUrl(home);
  const lan = running.network!.addresses()[0]!;
  const { hub, access } = running;
  const post = hub.createPost({ agent: "builder", message: SECRET, state: "needs-you", choices: ["Yes", "No"] });
  const cookie = `board-${new URL(lan).port}`;
  const agent = access.add("agent", "ci");
  const person = access.add("person", "phone");
  const machine = access.add("machine", "laptop");
  const as = {
    agent: { authorization: `Bearer ${agent.key}` } as Record<string, string>,
    machine: { authorization: `Bearer ${machine.key}` } as Record<string, string>,
    person: { cookie: `${cookie}=${person.key}` } as Record<string, string>,
  };
  const call = (base: string, method: string, url: string, headers: Record<string, string> = {}, body?: unknown) =>
    fetch(`${base}${url}`, {
      method,
      redirect: "manual",
      headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { ...running, dir, home, lan, post, cookie, agent, person, machine, as, call, yours: yourBrowser(running) };
}

/** Every route there is, and who from another network may use it. A new one has to be put here first. */
const ROUTES: Record<string, { agent: string[]; person: string[]; machine?: string[] }> = {
  "/api/access": { agent: [], person: ["GET"] },
  "/api/access/agent": { agent: [], person: ["POST"] },
  "/api/access/invite": { agent: [], person: ["POST"] },
  "/api/access/machine": { agent: [], person: ["POST"] },
  "/api/access/remove": { agent: [], person: ["POST"] },
  "/api/always-yes": { agent: [], person: ["POST"] },
  "/api/decisions": { agent: ["GET"], person: [] },
  "/api/devices": { agent: [], person: ["GET"] },
  "/api/devices/allow": { agent: [], person: ["POST"] },
  "/api/devices/answer": { agent: [], person: ["POST"] },
  "/api/devices/ask": { agent: [], person: ["POST"] },
  "/api/devices/cancel": { agent: [], person: ["POST"] },
  "/api/devices/check": { agent: [], person: ["POST"] },
  "/api/devices/remove": { agent: [], person: ["POST"] },
  "/api/devices/restore": { agent: [], person: ["POST"] },
  "/api/events": { agent: ["GET"], person: [] },
  "/api/events/agent": { agent: ["GET"], person: [] },
  "/api/health": { agent: ["GET"], person: [], machine: ["GET"] },
  "/api/hooks": { agent: ["GET", "POST"], person: [] },
  "/api/hooks/x": { agent: ["DELETE"], person: [] },
  "/api/hooks/x/test": { agent: ["POST"], person: [] },
  "/api/icons/x.svg": { agent: ["GET"], person: [] },
  "/api/images": { agent: ["POST"], person: [] },
  "/api/images/img_aaaaaaaaaaaaaaaaaaaa": { agent: ["GET"], person: [] },
  "/api/inbox": { agent: ["GET"], person: [] },
  "/api/items/x/dismiss": { agent: [], person: ["POST"] },
  "/api/logos/logo_aaaaaaaaaaaaaaaaaaaa": { agent: [], person: ["GET"] },
  "/api/nodes/sync": { agent: [], person: [], machine: ["POST"] },
  "/api/posts": { agent: ["GET", "POST"], person: [] },
  "/api/posts/x": { agent: ["GET"], person: [] },
  "/api/posts/x/delivery-ack": { agent: ["POST"], person: [] },
  "/api/posts/x/dismiss": { agent: [], person: ["POST"] },
  "/api/posts/x/nudge": { agent: [], person: ["POST"] },
  "/api/posts/x/replies": { agent: ["POST"], person: [] },
  "/api/posts/x/resolve": { agent: ["POST"], person: [] },
  "/api/posts/x/take": { agent: ["POST"], person: [] },
  "/api/posts/x/todo": { agent: [], person: ["POST"] },
  "/api/posts/x/wake-me": { agent: ["POST", "DELETE"], person: [] },
  "/api/previews": { agent: [], person: ["GET"] },
  "/api/push": { agent: [], person: ["GET"] },
  "/api/push/subscription": { agent: [], person: ["POST", "DELETE"] },
  "/api/push/test": { agent: [], person: ["POST"] },
  "/api/push/waiting": { agent: [], person: ["GET"] },
  "/api/read": { agent: ["GET"], person: [] },
  "/api/search": { agent: ["GET"], person: [] },
  "/api/sent/x": { agent: [], person: ["GET"] },
  "/api/settings": { agent: [], person: ["POST"] },
  "/api/state": { agent: ["GET"], person: [] },
  "/api/tasks": { agent: ["GET", "POST"], person: [] },
  "/api/tasks/x": { agent: [], person: ["PATCH", "DELETE"] },
  "/api/tasks/x/done": { agent: ["POST"], person: [] },
  "/api/tasks/x/reopen": { agent: [], person: ["POST"] },
  "/api/tasks/x/withdraw": { agent: ["POST"], person: [] },
  "/api/t3/action": { agent: ["POST"], person: [] },
  "/api/t3/confirm": { agent: [], person: [], machine: ["POST"] },
  "/api/t3/signin": { agent: [], person: ["GET", "POST"] },
  "/api/t3/signin/back": { agent: [], person: ["GET"] },
  "/api/t3/signin/remove": { agent: [], person: ["POST"] },
  "/api/t3/threads": { agent: ["GET"], person: [] },
  "/install": { agent: ["GET"], person: [] },
  "/install.sh": { agent: ["GET"], person: [] },
  "/mcp": { agent: ["GET", "POST", "DELETE"], person: [] },
  "/signin": { agent: [], person: ["GET"] },
};
/** Answers without a key, and only with how to get one. */
const SIGN_IN = "/api/access/signin";
const PAGES = ["/", "/index.html", "/app.html", "/main.js", "/version.json", "/manifest.json", "/sw.js", "/nothing-here", "/api", "/api/", "/api/nothing", "//api/state", "/API/state", "/api/state/", "/api/%73tate"];
const INSTRUCTIONS = ["/llms.txt", "/llm.txt", "/llms-full.txt", "/.well-known/llms.txt", "/agents.md", "/AGENTS.md", "/claude.md", "/instructions"];

// ---- One check in front of everything

test("every route in the source says here who it is for", () => {
  const found = new Set<string>();
  for (const file of readdirSync(path.join(root, "src/server"))) {
    const source = readFileSync(path.join(root, "src/server", file), "utf8");
    for (const [, exact] of source.matchAll(/pathname\s*===\s*"([^"]+)"/g)) found.add(exact!);
    for (const [, exact] of source.matchAll(/_PATH = "(\/api[^"]+)"/g)) found.add(exact!);
    for (const [, pattern] of source.matchAll(/pathname\.match\(\/(.+)\/\)/g)) {
      found.add(
        pattern!
          .replace(/\\\//g, "/")
          .replace(/^\^|\$$/g, "")
          .replace("(img_[a-f0-9]{20})(?:\\.(?:png|jpg|gif|webp))?", "img_aaaaaaaaaaaaaaaaaaaa")
          .replace("(logo_[a-f0-9]{20})", "logo_aaaaaaaaaaaaaaaaaaaa")
          .replace(/\((\[\^\/\]\+|\[a-z0-9\]\+|\[a-z0-9-\]\{1,64\})\)/g, "x")
          .replace("\\.svg", ".svg")
      );
    }
  }
  for (const page of ["/", SIGN_IN]) found.delete(page);
  expect([...found].filter((p) => !p.startsWith("/_") && p !== "/oauth/mcp/authorize").sort()).toEqual(Object.keys(ROUTES).sort());
});

test("whatever listens in the server has the guard in front of it", () => {
  let listeners = 0;
  for (const file of new Bun.Glob("**/*.ts").scanSync(path.join(root, "src/server"))) {
    const source = readFileSync(path.join(root, "src/server", file), "utf8");
    for (const { index } of source.matchAll(/\bBun\.serve\(\{/g)) {
      listeners++;
      const options = source.slice(index, source.indexOf("}));", index) + 1 || undefined).slice(0, 300);
      // The network's own takes what it is given, which is wrapped where it is made
      expect(options, `${file} listens without the guard`).toMatch(file === "network.ts" ? /tls, fetch \}/ : /fetch: guard\.wrap\(/);
    }
  }
  expect(listeners).toBe(3);
  const index = readFileSync(path.join(root, "src/server/index.ts"), "utf8");
  expect(index.match(/new NetworkListeners\(\{[^]*?\n    \}\);/)?.[0]).toContain("fetch: guard.wrap(handler, { network: true");
});

test("without a key nothing behind the guard is even asked, whatever is called and however", async () => {
  const { hub, access } = await open();
  let asked = 0;
  const guard = new Guard({ hub, access, isInstructions: () => false, addresses: () => [] });
  cleanups.push(() => guard.stop());
  const answer = guard.wrap(async () => (asked++, new Response(SECRET)), { network: true });
  const server = { port: 3333, requestIP: () => ({ address: "192.168.1.50" }) } as unknown as Server;
  for (const url of [...Object.keys(ROUTES), ...PAGES, "/a-route-from-next-year"]) {
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const res = await answer(new Request(`http://192.168.1.2:3333${url}`, { method }), server);
      expect([url, method, res.status]).toEqual([url, method, 401]);
    }
  }
  expect(asked).toBe(0);
});

test("no route gives anything away without a key that works", async () => {
  const { lan, call, access, agent, person, machine, cookie } = await open();
  const removed = access.add("agent", "old");
  access.remove(removed.id);
  const [, id] = agent.key.split("_");
  const nobody: Record<string, Record<string, string>> = {
    "no key": {},
    "a wrong key": { authorization: `Bearer board_${id}_${"0".repeat(32)}` },
    "nonsense": { authorization: "Bearer undefined" },
    "a removed key": { authorization: `Bearer ${removed.key}` },
    "a person's key as an agent's": { authorization: `Bearer ${person.key}` },
    "an agent's key as a person's": { cookie: `${cookie}=${agent.key}` },
    "a machine's key as a person's": { cookie: `${cookie}=${machine.key}` },
    "both the wrong way round": { authorization: `Bearer ${person.key}`, cookie: `${cookie}=${agent.key}` },
    "a wrong key beside a right cookie": { authorization: "Bearer x", cookie: `${cookie}=${person.key}` },
    "the key in the address only": {},
  };
  for (const [who, headers] of Object.entries(nobody)) {
    const query = who.endsWith("address only") ? `?key=${agent.key}&authorization=${agent.key}` : "";
    for (const [url, { agent: a, person: p, machine: m = [] }] of Object.entries(ROUTES)) {
      for (const method of new Set([...a, ...p, ...m])) {
        const res = await call(lan, method, url + query, headers, method === "POST" ? { agent: "x", message: "x" } : undefined);
        const text = await res.text();
        expect([who, method, url, [401, 429].includes(res.status), text.includes(SECRET)]).toEqual([who, method, url, true, false]);
      }
    }
    for (const page of PAGES) expect([401, 429]).toContain((await call(lan, "GET", page, headers)).status);
    for (const page of INSTRUCTIONS) {
      const text = await (await call(lan, "GET", page, { ...headers })).text();
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("/api/");
    }
  }
}, 20_000);

test("when something breaks, somebody from outside isn't shown the code", async () => {
  const { hub, access, as, lan } = await open();
  const guard = new Guard({ hub, access, isInstructions: () => false, addresses: () => [] });
  const said = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => (guard.stop(), said.mockRestore()));
  const answer = guard.wrap(async () => { throw new Error(SECRET); }, { network: true });
  const res = await answer(new Request(lan, { headers: { ...as.agent } }), { port: 1, requestIP: () => ({ address: "192.168.1.50" }) } as unknown as Server);
  expect(res.status).toBe(403);
  const broken = await answer(new Request(`${lan}/api/state`, { headers: as.agent }), { port: 1, requestIP: () => ({ address: "192.168.1.50" }) } as unknown as Server);
  expect([broken.status, (await broken.text()).includes(SECRET)]).toEqual([500, false]);
  // No Host at all, as in HTTP/1.0
  const { hostname, port } = new URL(lan);
  const got = await new Promise<string>((done) => {
    let text = "";
    void Bun.connect({ hostname, port: Number(port), socket: {
      open: (s) => void s.write("GET /api/state HTTP/1.0\r\n\r\n"),
      data: (s, chunk) => { text += chunk.toString(); if (text.includes("}")) s.end(); },
      close: () => done(text),
    } });
  });
  expect(got).toStartWith("HTTP/1.1 400");
  expect(got).not.toContain(".ts");
});

/** Sends exactly this over one connection, and gives back what came in until it is quiet. */
async function raw(base: string, ...sent: string[]): Promise<string> {
  const { hostname, port } = new URL(base);
  const socket = connect(Number(port), hostname);
  cleanups.push(() => socket.destroy());
  let got = "";
  socket.on("data", (data) => (got += data)).on("error", () => {});
  await once(socket, "connect");
  for (const text of sent) {
    const [before, end] = [got.length, Date.now() + 2000];
    socket.write(text.replace(/\n/g, "\r\n"));
    // An answer has come, and then nothing for twelve looks in a row
    for (let quiet = 0, seen = before; quiet < 12 && Date.now() < end; quiet++) {
      await Bun.sleep(5);
      if (got.length === before || got.length > seen) [quiet, seen] = [0, got.length];
    }
  }
  return got;
}
const statuses = (got: string) => [...got.matchAll(/HTTP\/1\.1 (\d+)/g)].map((m) => Number(m[1]));

test("each request on a connection needs its own key, however it is put together", async () => {
  const { lan, agent, hub } = await open();
  const key = `authorization: Bearer ${agent.key}\n`;
  const health = `GET /api/health HTTP/1.1\nhost: x\n${key}\n`;
  const state = "GET /api/state HTTP/1.1\nhost: x\n\n";
  for (const sent of [[health, state], [health + state]]) {
    const got = await raw(lan, ...sent);
    expect([statuses(got), got.includes(SECRET)]).toEqual([[200, 401], false]);
  }
  const odd: Record<string, string> = {
    "two lengths": `POST /api/access/signin HTTP/1.1\nhost: x\ncontent-length: 4\ntransfer-encoding: chunked\n\n0\n\n${state}`,
    "another address in the line": "GET http://localhost:3333/api/state HTTP/1.1\nhost: localhost:3333\n\n",
    "two hosts": "GET /api/state HTTP/1.1\nhost: localhost\nhost: 127.0.0.1\n\n",
    "another method on top": "POST /api/access HTTP/1.1\nhost: x\nx-http-method-override: GET\ncontent-length: 0\n\n",
    "a WebSocket": "GET /api/events HTTP/1.1\nhost: x\nconnection: upgrade\nupgrade: websocket\nsec-websocket-version: 13\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\n\n",
    "a script for a host": "GET /nothing HTTP/1.1\nhost: <script>alert(1)</script>\naccept: text/html\n\n",
    "a body without end": "POST /api/posts HTTP/1.1\nhost: x\ntransfer-encoding: chunked\n\n4\n{\"a\"\n",
    "a code without end": "POST /api/access/signin HTTP/1.1\nhost: x\ntransfer-encoding: chunked\n\n4\n{\"a\"\n",
    "a code of a gigabyte": "POST /api/access/signin HTTP/1.1\nhost: x\ncontent-length: 1000000000\n\n{",
  };
  for (const [what, sent] of Object.entries(odd)) {
    const got = await raw(lan, sent);
    const all = statuses(got);
    expect([what, all.length > 0, all.every((status) => [400, 401, 413].includes(status)), got.includes(SECRET), /<script>alert|\.ts\b/.test(got)]).toEqual([what, true, true, false, false]);
  }
  // Nor does a way round in the address get an agent to what is the human's
  for (const way of ["/api/posts/../access", "/api/posts/..%2faccess", "/api/posts/%2e%2e/access", "//api/access", "/API/access", "/api/access/", "/api\\access", "/api/hooks/../access?x", "/api/posts/x;/../../access"]) {
    const got = await raw(lan, `GET ${way} HTTP/1.1\nhost: x\n${key}\n`);
    expect([way, got.length > 0, got.includes('"entries"')]).toEqual([way, true, false]);
  }
  expect(hub.getState().stream).toHaveLength(1);
});

test("a browser without a key gets the page that asks for a code, at any address", async () => {
  const { lan, call } = await open();
  for (const page of ["/", "/signin", "/api/state", "/llms.txt"]) {
    const res = await call(lan, "GET", page, { accept: "text/html,*/*" });
    const text = await res.text();
    expect(res.status).toBe(401);
    expect(text).toContain("Sign in to Board");
    expect(text).not.toContain(SECRET);
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("cache-control")).toBe("no-store");
    // A device that was removed ends up here, and forgets what it saved
    const pictures = /name: "(\S+pictures\S+)"/.exec(readFileSync(path.join(import.meta.dir, "../src/web/sw.js"), "utf8"))![1];
    expect(text).toContain(`localStorage.removeItem("${STATE_CACHE_KEY}")`);
    expect(text).toContain(`caches.delete("${pictures}")`);
    // The code of a link is in the part that isn't sent, and gone from the address before anything else
    expect(text.indexOf("history.replaceState(")).toBeLessThan(text.indexOf("signIn(given[1])"));
  }
});

// ---- Agents and people

test("an agent's key opens what agents need, and nothing that is the human's", async () => {
  const { lan, call, as } = await open();
  for (const [url, { agent, person, machine = [] }] of Object.entries(ROUTES)) {
    for (const method of agent) {
      expect([url, method, keyMay("agent", method, url)]).toEqual([url, method, true]);
      const ctrl = new AbortController();
      const res = await fetch(lan + url, { method, headers: as.agent, body: method === "POST" ? "{}" : undefined, signal: ctrl.signal });
      expect([url, method, [401, 403].includes(res.status)]).toEqual([url, method, false]);
      ctrl.abort();
    }
    for (const method of [...person, ...machine].filter((m) => !agent.includes(m))) {
      expect([url, method, keyMay("agent", method, url)]).toEqual([url, method, false]);
      // Also when it says it is a browser
      for (const extra of [{}, { origin: lan, "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" }]) {
        const res = await call(lan, method, url, { ...as.agent, ...extra } as Record<string, string>, method === "GET" ? undefined : {});
        expect([url, method, res.status]).toEqual([url, method, 403]);
      }
    }
  }
  expect((await call(lan, "GET", "/", as.agent)).status).toBe(403);
});

test("a machine's key opens what a machine needs, and nothing more", async () => {
  const { lan, call, as } = await open();
  for (const [url, { agent, person, machine = [] }] of Object.entries(ROUTES)) {
    for (const method of new Set([...agent, ...person, ...machine])) {
      const res = await call(lan, method, url, { ...as.machine, origin: lan, "sec-fetch-site": "same-origin" }, method === "GET" ? undefined : {});
      const text = await res.text();
      expect([url, method, res.status === 403, text.includes(SECRET)]).toEqual([url, method, !machine.includes(method), false]);
    }
  }
  for (const page of [...PAGES, ...INSTRUCTIONS]) expect([page, (await call(lan, "GET", page, as.machine)).status]).toEqual([page, 403]);
});

test("an agent's key can't speak as the human", async () => {
  const { lan, call, as, post, hub } = await open();
  const browser = { ...as.agent, origin: lan, "sec-fetch-site": "same-origin" };
  for (const author of ["you", "You", " YOU ", "@you", "y\u200bou", "ｙｏｕ", "you\u00a0", "you\u034f", "you\ufe0f", "The human", "human", "always yes", "yоu", `you${" ".repeat(90)}x`, "Board"]) {
    for (const [url, body] of [
      [`/api/posts/${post.id}/take`, { author }],
      [`/api/posts/${post.id}/wake-me`, { author }],
      [`/api/posts/${post.id}/replies`, { author, message: "Yes" }],
      [`/api/posts/${post.id}/resolve`, { author }],
      ["/api/posts", { agent: author, message: "hi" }],
      ["/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_reply", arguments: { post_id: post.id, author, message: "Yes" } } }],
      ["/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bodo_reply", arguments: { post_id: post.id, author, message: "Yes" } } }],
    ] as const) {
      expect([author, url, (await call(lan, "POST", url, browser, body)).status]).toEqual([author, url, 403]);
    }
  }
  // Nor by saying it in a way that one part reads differently than the next
  const reply = (author: string) => `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"board_reply","arguments":{"post_id":"${post.id}","message":"Yes",${author}}}}`;
  for (const [url, body] of [
    [`/api/posts/${post.id}/replies`, '{"message":"Yes","author":"ci","author":"you"}'],
    [`/api/posts/${post.id}/replies`, '{"message":"Yes","author":"you","author":"ci","source":"human"}'],
    [`/api/posts/${post.id}/replies`, '\ufeff{"message":"Yes","author":"you"}'],
    [`/api/posts/${post.id}/replies`, '{"message":"Yes","\\u0061uthor":"you"}'],
    [`/api/posts/${post.id}/replies`, '{"message":"Yes","author":["you"]}'],
    [`/api/posts/${post.id}/replies`, '[{"message":"Yes","author":"you"}]'],
    ["/mcp", reply('"author":"ci","author":"you"')],
    ["/mcp", `[${reply('"author":"you"')}]`],
    ["/mcp", `\ufeff${reply('"author":"you"')}`],
    ["/mcp", reply('"author":"ci"').replace('"params":', '"params":{"name":"x"},"params":').replace('"author":"ci"', '"author":"you"')],
  ] as const) {
    await fetch(lan + url, { method: "POST", headers: { ...browser, "content-type": "application/json" }, body });
  }
  expect(hub.db.getPost(post.id)!.replies.filter((r) => r.source === "human" || r.author !== "ci")).toEqual([]);
  hub.db.db.query("DELETE FROM replies").run();

  // Under its own name it is an agent's, whatever it says it is
  await call(lan, "POST", `/api/posts/${post.id}/replies`, browser, { author: "ci", message: "Yes", source: "human" });
  await call(lan, "POST", "/api/posts", browser, { agent: "ci", message: "hello", source: "cli" });
  expect(hub.db.getPost(post.id)!.replies.map((r) => [r.author, r.source])).toEqual([["ci", "http"]]);
  expect(hub.getState().stream.find((p) => p.agent === "ci")!.source).toBe("http");
});

test("the agent that asked is told whether the human answered or another agent did", async () => {
  const { home, lan, call, as, post, hub } = await open();
  const events: string[] = [];
  cleanups.push(hub.subscribe((e) => void (e.type === "agent_event" && events.push((e.data as { text: string }).text))));
  await call(lan, "POST", `/api/posts/${post.id}/replies`, as.agent, { author: "release-captain", message: "Yes" });
  await call(home, "POST", `/api/posts/${post.id}/replies`, { origin: home }, { author: "you", source: "human", message: "No" });
  expect(events.map((text) => text.split("\n")[0])).toEqual([
    `[Board reply to post:${post.id}] release-captain, an agent, answered your question on Board.`,
    `[Board reply to post:${post.id}] The human answered your question on Board.`,
  ]);
  const read = await (await call(home, "GET", "/api/read?for=someone-else")).text();
  expect(read).toMatch(/↳ release-captain \(http, now\): Yes\n.*↳ you \(human, now\): No/);
  const { answers } = (await (await call(home, "POST", "/api/posts", {}, { agent: "builder", message: "Going on" })).json()) as { answers: PostAnswer[] };
  expect(answers[0]!.replies.map((r) => [r.author, r.source])).toEqual([["release-captain", "http"], ["you", "human"]]);
});

test("a person signs in with a code once, and can then do what they can at home", async () => {
  const { lan, call, access, cookie, post, hub } = await open();
  const { code } = access.invite();
  const res = await call(lan, "POST", "/api/access/signin", { origin: lan, "user-agent": "Mozilla/5.0 (iPhone) Version/26.0 Safari/604.1" }, { code: code.toLowerCase().replace("-", " ") });
  expect(res.status).toBe(200);
  const set = res.headers.get("set-cookie")!;
  expect(set).toMatch(new RegExp(`^${cookie}=board_\\w{8}_\\w{32}; Path=/; Max-Age=\\d+; HttpOnly; SameSite=Lax$`));
  expect(await res.text()).not.toContain("board_");
  // Only once
  expect((await call(lan, "POST", "/api/access/signin", {}, { code })).status).toBe(401);

  const me = { cookie: set.split(";")[0]! };
  const page = await call(lan, "GET", "/", { ...me, accept: "text/html" });
  expect([page.status, page.headers.get("x-frame-options")]).toEqual([200, "DENY"]);
  expect(await page.text()).toContain(SECRET);
  expect((await call(lan, "GET", "/signin", { ...me, accept: "text/html" })).headers.get("location")).toBe("/");
  // Browsers say nothing about themselves on plain http, except where a post comes from
  await call(lan, "POST", `/api/posts/${post.id}/replies`, { ...me, origin: lan }, { author: "you", message: "Yes" });
  expect(hub.db.getPost(post.id)!.replies.map((r) => [r.author, r.message])).toEqual([["you", "Yes"]]);
  expect((await call(lan, "POST", "/api/settings", { ...me, origin: lan }, { agentsWake: false })).status).toBe(200);

  const state = (await (await call(lan, "GET", "/api/access", me)).json()) as AccessState;
  expect(state.entries.find((e) => e.id === state.you)).toMatchObject({ name: "iPhone, Safari", kind: "person", usedFrom: "127.0.0.1" });
  expect(JSON.stringify(state)).not.toMatch(/board_|hash/);
});

test("another website can't use the cookie of somebody who is signed in", async () => {
  const { lan, call, as, hub } = await open();
  const evil = { ...as.person, origin: "https://evil.example" };
  for (const url of ["/api/posts", "/api/settings", "/api/access/invite", "/api/access/agent", "/mcp"]) {
    expect((await call(lan, "POST", url, evil, { agent: "x", message: "x", name: "x" })).status).toBe(403);
  }
  expect((await call(lan, "GET", "/api/state", { ...as.person, "sec-fetch-site": "cross-site" })).status).toBe(403);
  // A name that was pointed at this address
  expect((await call(lan, "GET", "/api/state", { ...as.person, host: "evil.example" })).status).toBe(200);
  expect((await call(lan, "GET", "/api/state", { host: "evil.example" })).status).toBe(401);
  expect(hub.getState().stream).toHaveLength(1);
});

// ---- Pretending to be at home

const FORGED: Record<string, string>[] = [
  { "x-forwarded-for": "127.0.0.1" },
  { "x-forwarded-for": "100.64.0.1" },
  { "x-forwarded-for": "::1, fd7a:115c:a1e0::1" },
  { "x-real-ip": "127.0.0.1" },
  { forwarded: "for=127.0.0.1;host=localhost" },
  { "tailscale-user-login": "me@example.com", "tailscale-user-name": "Me" },
  { host: "localhost" },
  { host: "127.0.0.1:3333" },
  { host: "studio.example.ts.net", "x-forwarded-for": "100.64.0.1", "x-forwarded-proto": "https" },
  { origin: "http://127.0.0.1:3333", host: "127.0.0.1:3333", "sec-fetch-site": "same-origin" },
];

test("no header makes a caller from another network look like one at home", async () => {
  const { lan, call } = await open();
  for (const forged of FORGED) expect([forged, (await call(lan, "GET", "/api/state", forged)).status]).toEqual([forged, 401]);
});

test("at home no key is needed, unless a program there passed on somebody from outside", async () => {
  const { home, call, as, access } = await open();
  const status = async (headers: Record<string, string>) => (await call(home, "GET", "/api/state", headers)).status;
  for (const ok of [{}, { "x-forwarded-for": "100.64.0.1" }, { "x-forwarded-for": "fd7a:115c:a1e0::5", "x-forwarded-proto": "https", "x-forwarded-host": "studio.example.ts.net" }, { "x-forwarded-for": "8.8.8.8, 100.64.0.1" }, { "x-forwarded-for": "127.0.0.1" }]) {
    expect([ok, await status(ok as Record<string, string>)]).toEqual([ok, 200]);
  }
  const outside: Record<string, string>[] = [
    { "x-forwarded-for": "192.168.1.50" },
    { "x-forwarded-for": "127.0.0.1, 192.168.1.50" },
    { "x-forwarded-for": "100.64.0.1, 203.0.113.9" },
    { "x-forwarded-for": "100.64.0.1", "x-real-ip": "192.168.1.50" },
    { "x-real-ip": "10.0.0.8" },
    { forwarded: "for=192.168.1.50" },
    { "x-forwarded-for": "100.64.0.1", forwarded: "for=192.168.1.50" },
    { "x-forwarded-proto": "https" },
    { via: "1.1 proxy" },
    { "x-forwarded-for": "" },
    { "x-forwarded-for": "unknown" },
  ];
  for (const headers of outside) expect([headers, await status(headers)]).toEqual([headers, 401]);
  // With one it works, and signing in sends the cookie over https only when that is what they use
  expect(await status({ "x-forwarded-for": "192.168.1.50", ...as.agent })).toBe(200);
  const res = await call(home, "POST", "/api/access/signin", { "x-forwarded-for": "192.168.1.50", "x-forwarded-proto": "https" }, { code: access.invite().code });
  expect(res.headers.get("set-cookie")).toContain("; Secure");
});

test("at home only a name that nobody else can have is answered, for all there is", async () => {
  const { home, call, hub, names, yours } = await open();
  names.add("board-1.example.ts.net");
  const { port } = new URL(home);
  // A page that has its own name lead here is on the same site as what it asks for
  const from = async (name: string, method = "GET", url = "/api/state") => {
    const host = `${name}:${port}`;
    return (await call(home, method, url, { host, ...yours, origin: `http://${host}`, "sec-fetch-site": "same-origin" }, method === "POST" ? {} : undefined)).status;
  };
  for (const name of ["evil", "evil.local", "board.local", "board", "evil.com", "studio.evil.com", "office-mac.evil.com", "office-mac-x.local", "us-nyc-wg-301", "evil-ts.net", "localhost.evil.com", "local"]) {
    expect([name, await from(name), await from(name, "POST", "/api/access/invite"), await from(name, "GET", "/llms.txt")]).toEqual([name, 403, 403, 403]);
  }
  hub.setBoardUrl("https://board.home.example");
  for (const name of ["localhost", "board.localhost", "127.0.0.1", "[::1]", "192.168.1.5", "bodo", "BODO", "studio", "board-1", "studio.example.ts.net", "office-mac", "office-mac.local", "Office-Mac.local.", "office-mac-2.local", "board.home.example"]) {
    expect([name, await from(name), await from(name, "POST", "/api/access/invite")]).toEqual([name, 200, 201]);
  }
  const refused = await call(home, "GET", "/api/state", { host: "evil.local:80" });
  expect(((await refused.json()) as { error: string }).error).toContain("--url http://evil.local:80");
});

test("a name this computer gets later is known soon, and asked for no more often than that", async () => {
  let [reads, there] = [0, [] as string[]];
  const names = new OwnNames(new PeerLookup(async () => new Map()), async () => (reads++, there), 30);
  expect([await names.has("mac"), await names.has("mac"), reads]).toEqual([false, false, 1]);
  there = ["mac"];
  await Bun.sleep(40);
  expect([await names.has("mac"), await names.has("mac.local"), reads]).toEqual([true, true, 2]);
  expect(namesOfThis("# 127.0.0.1 no\n127.0.0.1\tlocalhost board # yes\n::1 six\n10.0.0.2 other\n192.168.1.5 desk\n", ["192.168.1.5"])).toEqual(["localhost", "board", "six", "desk"]);
});

test("a port that somebody opened to the internet answers nobody", async () => {
  const { hub, access, as } = await open();
  const guard = new Guard({ hub, access, isInstructions: () => false, addresses: () => [] });
  cleanups.push(() => guard.stop());
  const answer = guard.wrap(async () => new Response(SECRET), { network: true });
  const from = async (address: string, headers = {}) =>
    (await answer(new Request("http://192.168.1.2:3333/api/state", { headers }), { port: 3333, requestIP: () => ({ address }) } as unknown as Server)).status;
  expect(await from("203.0.113.9", as.agent)).toBe(403);
  expect(await from("2001:db8::9", as.agent)).toBe(403);
  expect(await from("::ffff:203.0.113.9", as.agent)).toBe(403);
  expect(await from("::ffff:192.168.1.50", as.agent)).toBe(200);
  expect(await from("fe80::1%en0", as.agent)).toBe(200);
  // Nobody is at home on the network's listener, not even this computer
  expect(await from("127.0.0.1")).toBe(401);
  expect(await from("100.64.0.1")).toBe(401);
});

test("the caller is who the nearest program says it is", () => {
  const caller = (headers: Record<string, string>, ip: string) => callerAddresses(new Request("http://x", { headers }), ip);
  expect(caller({ "x-forwarded-for": "10.0.0.1" }, "192.168.1.50")).toEqual(["192.168.1.50"]);
  expect(caller({ "x-forwarded-for": "1.1.1.1, 10.0.0.1" }, "127.0.0.1")).toEqual(["10.0.0.1"]);
  expect(caller({ "x-forwarded-for": "100.64.0.1", "x-real-ip": "100.90.0.7" }, "127.0.0.1")).toEqual(["100.64.0.1", "100.90.0.7"]);
  expect(caller({}, "::ffff:127.0.0.1")).toEqual(["127.0.0.1"]);
  expect(caller({ via: "x" }, "127.0.0.1")).toEqual([""]);
});

/** What the home listener on this computer's Tailscale address says to a caller. */
function atTailnet({ hub, access }: { hub: BoardHub; access: Access }, more: Partial<GuardOptions>) {
  const guard = new Guard({ hub, access, isInstructions: () => false, addresses: () => [], ...more });
  cleanups.push(() => guard.stop());
  const answer = guard.wrap(async (req) => new Response(req.headers.get("x-board-helper") ?? "in"));
  return async (address: string, headers: Record<string, string> = {}) => {
    const res = await answer(new Request("http://100.64.0.1:3333/api/state", { headers }), { port: 3333, requestIP: () => ({ address }) } as unknown as Server);
    return res.status === 200 ? await res.text() : res.status;
  };
}

test("somebody on another network that uses Tailscale's addresses needs a key", async () => {
  const board = await open();
  const from = atTailnet(board, { peers: new PeerLookup(async () => tailnet()) });
  for (const ip of ["100.64.0.1", "100.64.0.2", "::ffff:100.64.0.2", "fd7a:115c:a1e0::5", "127.0.0.1"]) {
    expect([ip, await from(ip), await from("127.0.0.1", { "x-forwarded-for": ip })]).toEqual([ip, "in", "in"]);
  }
  for (const ip of ["100.90.0.7", "::ffff:100.90.0.7", "fd7a:115c:a1e0::99"]) {
    expect([ip, await from(ip), await from("127.0.0.1", { "x-forwarded-for": ip })]).toEqual([ip, 401, 401]);
  }
  // A proxy that sets one header and lets the caller have the other
  expect(await from("127.0.0.1", { "x-forwarded-for": "100.64.0.2", "x-real-ip": "100.90.0.7" })).toBe(401);
  expect(await from("100.90.0.7", board.as.agent)).toBe("in");
});

test("nobody on the tailnet is kept out because the list is old, or because Tailscale doesn't answer", async () => {
  const board = await open();
  let list: () => Map<string, Peer> = () => {
    throw new Error("not running");
  };
  const from = atTailnet(board, { peers: new PeerLookup(async () => list(), 20) });
  expect(await from("100.64.0.9")).toBe("in");
  list = tailnet;
  await Bun.sleep(30);
  expect(await from("100.64.0.9")).toBe(401);
  // It has just joined
  list = () => tailnet().set("100.64.0.9", { name: "new", self: false });
  await Bun.sleep(30);
  expect(await from("100.64.0.9")).toBe("in");
  // Without names on the tailnet the addresses still count
  const unnamed = new PeerLookup(async () => peersIn({ Self: { TailscaleIPs: ["100.64.0.1"] }, Peer: { a: { DNSName: "", TailscaleIPs: ["100.64.0.2"] } } }));
  expect([await unnamed.isOnTailnet("100.64.0.2"), await unnamed.isOnTailnet("100.64.0.3"), await unnamed.find("100.64.0.2"), await unnamed.hasNamed("")]).toEqual([true, false, null, false]);
});

test("what Tailscale lists only counts while it is connected", async () => {
  // It goes on listing what it knew when it is off, and can be on another account by then
  const list = {
    Self: { ID: "n1", DNSName: "studio.example.ts.net.", OS: "macOS", UserID: 1, TailscaleIPs: ["100.64.0.1"] },
    Peer: { a: { ID: "n9", DNSName: "iphone.example.ts.net.", OS: "iOS", UserID: 1, TailscaleIPs: ["100.64.0.9"] } },
  };
  let state: string | undefined = "Running";
  const peers = new PeerLookup(async () => peersFrom(JSON.stringify({ BackendState: state, ...list })), 0);
  expect([(await peers.phones())?.length, await peers.at("100.64.0.9"), await peers.isOnTailnet("100.64.0.3")]).toMatchObject([1, { name: "iphone", phone: true }, false]);
  for (state of ["Stopped", "Starting", "NeedsLogin", "NoState", undefined]) {
    expect([await peers.phones(), await peers.at("100.64.0.9", true), await peers.isOnTailnet("100.64.0.3")]).toEqual([undefined, undefined, true]);
  }
});

test("the board's own helper vouches for callers on its tailnet, and nobody can pass for it", async () => {
  const board = await open();
  const helper = { key: "k", old: false };
  const from = atTailnet(board, { peers: new PeerLookup(async () => tailnet()), helper });
  // On another tailnet than this computer. The key goes no further
  const caller = { "x-forwarded-for": "100.90.0.7", "x-forwarded-proto": "https" };
  expect(await from("127.0.0.1", { ...caller, "x-board-helper": "k" })).toBe("in");
  expect(await from("127.0.0.1", { ...caller, "x-board-helper": "x" })).toBe(401);
  expect(await from("127.0.0.1", { "x-forwarded-for": "192.168.1.50", "x-board-helper": "k" })).toBe(401);
  expect(await from("100.90.0.7", { "x-board-helper": "k" })).toBe(401);
  // One from before that couldn't be built anew
  helper.old = true;
  expect(await from("127.0.0.1", caller)).toBe("in");
  expect(await from("100.90.0.7")).toBe(401);
});

test("only the human gives access, and an agent at home is told so", async () => {
  const { home, call, agent, yours } = await open();
  for (const [url, body] of [["/api/access/invite", {}], ["/api/access/agent", { name: "x" }], ["/api/access/remove", { id: agent.id }]] as const) {
    expect((await call(home, "POST", url, {}, body)).status).toBe(403);
    expect((await call(home, "POST", url, { origin: "https://evil.example" }, body)).status).toBe(403);
  }
  expect((await call(home, "POST", "/api/access/invite", yours, {})).status).toBe(201);
  expect((await call(home, "POST", "/api/access/remove", yours, { id: agent.id })).status).toBe(200);
});

// ---- Taking access away

async function reads(res: Response) {
  const reader = res.body!.getReader();
  await reader.read();
  return async () => {
    while (!(await reader.read()).done);
    return true;
  };
}

test("removing a key ends what is open with it, from Settings or from the command line", async () => {
  const { lan, home, call, as, agent, person, dir, yours } = await open(true);
  const streams = await Promise.all([
    call(lan, "GET", "/api/events", as.agent).then(reads),
    call(lan, "GET", "/api/events/agent?for=ci", as.agent).then(reads),
    call(lan, "GET", "/mcp", { ...as.agent, accept: "text/event-stream" }).then(reads),
  ]);
  const others = await call(lan, "GET", "/api/events", as.person).then(reads);

  await call(home, "POST", "/api/access/remove", yours, { id: agent.id });
  expect(await Promise.all(streams.map((end) => end()))).toEqual([true, true, true]);
  expect((await call(lan, "GET", "/api/state", as.agent)).status).toBe(401);
  expect((await call(lan, "GET", "/api/state", as.person)).status).toBe(200);

  // Another program writes to the same file
  const commandLine = new Access(path.join(dir, ACCESS_FILE));
  commandLine.remove(person.id);
  commandLine.close();
  expect(await others()).toBe(true);
}, 8000);

/** Sets up everything that goes on working by itself, with the keys of an agent, a machine and a person. */
async function setUp({ lan, call, as }: Awaited<ReturnType<typeof open>>) {
  const url = "https://hooks.example.com/x";
  const hook = await call(lan, "POST", "/api/hooks", as.agent, { agent: "ci", url, secret: "whsec_ci" });
  const asked = await call(lan, "POST", "/api/posts", as.agent, { agent: "ci", message: "Ship?", state: "needs-you", callbackUrl: url });
  const told = await call(lan, "POST", "/mcp", as.agent, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_post", arguments: { agent: "ci", message: "Merge?", state: "needs-you", callback_url: url } } });
  const joined = await call(lan, "POST", "/api/nodes/sync", as.machine, { host: "laptop", relayUrl: "http://x:1", projects: [], threads: [], workflowQuestions: [] });
  const p256dh = Buffer.from([4, ...crypto.getRandomValues(new Uint8Array(64))]).toString("base64url");
  const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
  const push = await call(lan, "POST", "/api/push/subscription", { ...as.person, origin: lan }, { endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh, auth } });
  const code = await call(lan, "POST", "/api/access/invite", { ...as.person, origin: lan }, {});
  expect([hook, asked, told, joined, push, code].map((r) => r.status)).toEqual([201, 201, 200, 200, 201, 201]);
  return ((await code.json()) as { code: string }).code;
}
const whatIsLeft = (db: Awaited<ReturnType<typeof open>>["db"]) => ({
  hooks: db.listAgentHooks().length,
  callbacks: (db.db.query(`SELECT count(*) AS n FROM posts WHERE callback_url IS NOT NULL OR callback_secret IS NOT NULL`).get() as { n: number }).n,
  machines: db.listT3Nodes().length,
  alerts: db.listPushSubscriptions().length,
});
const ALL = { hooks: 1, callbacks: 2, machines: 1, alerts: 1 };
const NOTHING = { hooks: 0, callbacks: 0, machines: 0, alerts: 0 };

test("removing somebody ends all they set up", async () => {
  const b = await open(true);
  const { home, call, access, agent, machine, person, db, yours } = b;
  const code = await setUp(b);
  expect(whatIsLeft(db)).toEqual(ALL);
  const remove = (id: string) => call(home, "POST", "/api/access/remove", yours, { id });
  await remove(agent.id);
  expect(whatIsLeft(db)).toEqual({ ...ALL, hooks: 0, callbacks: 0 });
  await remove(machine.id);
  expect(whatIsLeft(db)).toEqual({ ...NOTHING, alerts: 1 });
  await remove(person.id);
  expect(whatIsLeft(db)).toEqual(NOTHING);
  // It could have let itself in again with this
  expect(access.redeem(code, "back again")).toBeNull();
});

test("also when the command line removes them, whether the board is running or not", async () => {
  const b = await open(true);
  const code = await setUp(b);
  const commandLine = new Access(path.join(b.dir, ACCESS_FILE));
  cleanups.push(() => commandLine.close());
  // Nobody has to call for it to notice
  commandLine.remove(b.agent.id);
  await Bun.sleep(2300);
  expect(whatIsLeft(b.db)).toEqual({ ...ALL, hooks: 0, callbacks: 0 });

  b.stop();
  cleanups.splice(cleanups.indexOf(b.stop), 1);
  for (const { id } of [b.machine, b.person]) commandLine.remove(id);
  const again = startBoardServer({ port: 0, dbPath: path.join(b.dir, "board.sqlite"), hubHost: "studio", maintenance: false });
  cleanups.push(again.stop);
  expect(whatIsLeft(again.db)).toEqual(NOTHING);
  expect(again.access.redeem(code, "back again")).toBeNull();
}, 10_000);

test("what was set up at home stays, whoever is removed", async () => {
  const { home, lan, call, as, agent, person, db, access, yours } = await open();
  const url = "https://hooks.example.com/x";
  await call(home, "POST", "/api/hooks", {}, { agent: "builder", url, secret: "whsec_mine" });
  await call(home, "POST", "/api/posts", {}, { agent: "builder", message: "Ship?", state: "needs-you", callbackUrl: url });
  const code = access.invite().code;
  // From a signed-in phone, it is still the same human who changes it
  await call(lan, "POST", "/api/hooks", { ...as.person, origin: lan }, { agent: "builder", url: `${url}2` });
  expect(db.getAgentHook("builder")!.secret).toBe("whsec_mine");
  // Putting it right at home makes it theirs again
  await call(home, "POST", "/api/hooks", {}, { agent: "builder", url });
  for (const { id } of [agent, person]) await call(home, "POST", "/api/access/remove", yours, { id });
  expect(whatIsLeft(db)).toMatchObject({ hooks: 1, callbacks: 1 });
  expect(access.redeem(code, "phone")).not.toBeNull();
});

test("an agent's key can change or delete a web hook that it set up, and nobody else's", async () => {
  const { home, lan, call, as, agent, access, db, yours } = await open();
  const url = "https://hooks.example.com/x";
  const long = "n".repeat(80);
  const other = { authorization: `Bearer ${access.add("agent", "other").key}` };
  const set = async (base: string, who: Record<string, string>, name: string, to = url) => (await call(base, "POST", "/api/hooks", who, { agent: name, url: to })).status;
  const drop = async (who: Record<string, string>, name: string) => (await call(lan, "DELETE", `/api/hooks/${encodeURIComponent(name)}`, who)).status;
  expect([await set(home, {}, "builder"), await set(home, {}, long), await set(lan, { ...as.person, origin: lan }, "phone")]).toEqual([201, 201, 201]);
  expect([await set(lan, as.agent, "ci"), await set(lan, as.agent, "ci", `${url}2`)]).toEqual([201, 200]);
  // However the name is written, as long as it comes down to the same
  for (const name of ["builder", "Builder", " @builder ", "@@builder", "@ builder", "phone", long, `${long}more`, `@${long}`]) {
    expect([name, await set(lan, as.agent, name, `${url}3`), await drop(as.agent, name)]).toEqual([name, 409, 409]);
  }
  expect([await set(lan, other, "ci", `${url}3`), await drop(other, "ci"), await drop(other, "nobody")]).toEqual([409, 409, 404]);
  expect(db.listAgentHooks().map((h) => [h.agent, h.url])).toEqual([["builder", url], ["ci", `${url}2`], [long, url], ["phone", url]]);
  // So the end of a key takes only what is its own
  await call(home, "POST", "/api/access/remove", yours, { id: agent.id });
  expect(db.listAgentHooks().map((h) => h.agent)).toEqual(["builder", long, "phone"]);
  expect([await set(lan, other, "ci"), await drop(other, "ci")]).toEqual([201, 200]);
});

test("a call that was waiting when its key went gets no answer", async () => {
  const { lan, call, as, agent, post, access, hub } = await open();
  const waiting = call(lan, "GET", `/api/posts/${post.id}?wait=5`, as.agent);
  await Bun.sleep(100);
  access.remove(agent.id);
  hub.createReply({ postId: post.id, author: "you", message: SECRET, source: "human" }, true);
  const res = await waiting;
  expect([res.status, (await res.text()).includes(SECRET)]).toEqual([401, false]);
});

/** Sends a request except for its last character, and that when it is told to. */
async function heldBack(base: string, method: string, url: string, headers: Record<string, string>, body: string | Uint8Array) {
  const { hostname, port, host } = new URL(base);
  const socket = connect(Number(port), hostname);
  cleanups.push(() => socket.destroy());
  const status = new Promise<number>((done) => socket.once("data", (data) => done(Number(String(data).slice(9, 12)))));
  await once(socket, "connect");
  const all = Buffer.from(body);
  const lines = Object.entries({ host, "content-type": "application/json", "content-length": String(all.length), ...headers }).map(([k, v]) => `${k}: ${v}\r\n`);
  socket.write(`${method} ${url} HTTP/1.1\r\n${lines.join("")}\r\n`);
  socket.write(all.subarray(0, -1));
  return { finish: () => (socket.write(all.subarray(-1)), status) };
}

test("what was begun before a key went doesn't count when the rest comes after", async () => {
  const b = await open(true);
  const { lan, home, call, as, post, db, hub, access, yours } = b;
  await setUp(b);
  const before = { posts: hub.getState().stream.length, left: whatIsLeft(db), settings: hub.getState().settings, keys: access.list().length };
  const me = { ...as.person, origin: lan };
  const url = "https://hooks.example.com/x";
  const p256dh = Buffer.from([4, ...crypto.getRandomValues(new Uint8Array(64))]).toString("base64url");
  const endpoint = { endpoint: "https://fcm.googleapis.com/fcm/send/y", keys: { p256dh, auth: Buffer.alloc(16, 1).toString("base64url") } };
  const mcp = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_post", arguments: { agent: "ci", message: "late" } } };
  const all: Record<string, [string, string, Record<string, string>, unknown]> = {
    "a phone answers": ["POST", `/api/posts/${post.id}/replies`, me, { author: "you", source: "human", message: "Yes" }],
    "a phone turns on alerts": ["POST", "/api/push/subscription", me, endpoint],
    "a phone changes a setting": ["POST", "/api/settings", me, { agentsWake: false }],
    "a phone makes a code": ["POST", "/api/access/invite", me, {}],
    "a phone lets an agent in": ["POST", "/api/access/agent", me, { name: "late" }],
    "an agent posts": ["POST", "/api/posts", as.agent, { agent: "ci", message: "late", state: "needs-you", callbackUrl: url }],
    "an agent posts through MCP": ["POST", "/mcp", as.agent, mcp],
    "an agent sets up a hook": ["POST", "/api/hooks", as.agent, { agent: "late", url }],
    "an agent sends a picture": ["POST", "/api/images", { ...as.agent, "content-type": "image/png" }, png(40, 40)],
    "an agent starts work in T3": ["POST", "/api/t3/action", as.agent, { action: "send", host: "laptop", threadId: "t", message: "late" }],
    "a machine joins": ["POST", "/api/nodes/sync", as.machine, { host: "laptop", relayUrl: "http://x:1", projects: [], threads: [], workflowQuestions: [] }],
  };
  const asked = spyOn(hub, "runT3Action");
  const held = await Promise.all(Object.entries(all).map(async ([what, [method, to, headers, body]]) => ({ what, ...(await heldBack(lan, method, to, headers, body instanceof Uint8Array ? body : JSON.stringify(body))) })));
  await Bun.sleep(60);
  for (const { id } of [b.person, b.agent, b.machine]) await call(home, "POST", "/api/access/remove", yours, { id });
  for (const { what, finish } of held) expect([what, await finish()]).toEqual([what, 401]);

  expect(hub.db.getPost(post.id)!.replies).toEqual([]);
  expect(before.left).toEqual(ALL);
  expect(whatIsLeft(db)).toEqual(NOTHING);
  expect([hub.getState().stream.length, hub.getState().settings, access.list().length]).toEqual([before.posts, before.settings, before.keys - 3]);
  expect((db.db.query("SELECT count(*) AS n FROM images").get() as { n: number }).n).toBe(0);
  expect(asked).not.toHaveBeenCalled();
});

test("what a call set up while its key went goes as well, without waiting for the next look", async () => {
  const { hub, access, agent, as, db } = await open();
  const guard = new Guard({ hub, access, isInstructions: () => false, addresses: () => [] });
  cleanups.push(() => guard.stop());
  const answer = guard.wrap(async () => {
    access.remove(agent.id);
    guard.sweep();
    db.upsertAgentHook({ agent: "late", url: "https://hooks.example.com/x", keyId: agent.id });
    return new Response("done");
  }, { network: true });
  const res = await answer(new Request("http://192.168.1.2:3333/api/hooks", { method: "POST", headers: as.agent, body: "{}" }), { port: 3333, requestIP: () => ({ address: "192.168.1.50" }) } as unknown as Server);
  expect([res.status, db.listAgentHooks()]).toEqual([401, []]);
});

test("a picture that is too big is refused before it is read, and one that breaks off isn't kept", async () => {
  const { lan, as, db } = await open();
  const big = `POST /api/images HTTP/1.1\nhost: x\nauthorization: ${as.agent.authorization}\ncontent-type: image/png\ncontent-length: 20000000\n\nx`;
  expect(statuses(await raw(lan, big))).toEqual([413]);
  const { hostname, port } = new URL(lan);
  const socket = connect(Number(port), hostname);
  await once(socket, "connect");
  socket.write(`POST /api/images HTTP/1.1\r\nhost: x\r\nauthorization: ${as.agent.authorization}\r\ncontent-length: 500\r\n\r\nhalf`);
  await Bun.sleep(40);
  socket.destroy();
  await Bun.sleep(40);
  expect((db.db.query("SELECT count(*) AS n FROM images").get() as { n: number }).n).toBe(0);
  // The whole of one still comes through
  const sent = await fetch(`${lan}/api/images`, { method: "POST", headers: { ...as.agent, "content-type": "image/png" }, body: png(40, 40) });
  const form = new FormData();
  form.set("file", new Blob([png(41, 40)]), "a.png");
  expect([sent.status, (await fetch(`${lan}/api/images`, { method: "POST", headers: as.agent, body: form })).status]).toEqual([201, 201]);
});

// ---- Guessing

test("guessing a code gets slower and slower, and a code can't be tried forever", async () => {
  const { lan, call, access } = await open();
  const guess = (code: string, headers = {}) => call(lan, "POST", "/api/access/signin", headers, { code });
  for (let i = 0; i < 6; i++) expect((await guess(`AAAA-000${i}`)).status).toBe(401);
  const slowed = await guess("AAAA-0009");
  expect([slowed.status, Number(slowed.headers.get("retry-after")) > 0]).toEqual([429, true]);
  expect((await guess(access.invite().code)).status).toBe(429);
  // A program on this computer that passes others on can say that each is somebody else, but not for long
  const claimed: number[] = [];
  for (let i = 0; i < 110; i++) claimed.push((await guess("AAAA-0000", { "x-forwarded-for": `192.168.1.${i}` })).status);
  expect([claimed[0], claimed.at(-1)]).toEqual([401, 429]);

  const { code } = access.invite();
  setSystemTime(Date.now() + 11 * 60_000);
  expect(access.redeem(code, "late")).toBeNull();
  for (const bad of [undefined, 5, {}, "", "x".repeat(5000)]) expect([400, 401, 413, 429]).toContain((await call(lan, "POST", "/api/access/signin", {}, { code: bad })).status);
});

test("many guesses that are finished at the same moment are no way around that", async () => {
  const { lan } = await open();
  const { hostname, port } = new URL(lan);
  const body = JSON.stringify({ code: "AAAA-0000" });
  const guesses = await Promise.all(
    Array.from({ length: 40 }, async () => {
      const socket = connect(Number(port), hostname);
      cleanups.push(() => socket.destroy());
      const answer = new Promise<string>((done) => socket.once("data", (data) => done(String(data).slice(9, 12))));
      await once(socket, "connect");
      socket.write(`POST /api/access/signin HTTP/1.1\r\nhost: ${hostname}\r\ncontent-length: ${body.length}\r\n\r\n${body.slice(0, -1)}`);
      return { finish: () => socket.write(body.slice(-1)), answer };
    })
  );
  await Bun.sleep(50);
  for (const { finish } of guesses) finish();
  const said = await Promise.all(guesses.map(({ answer }) => answer));
  expect(said.filter((status) => status === "401").length).toBeLessThanOrEqual(6);
  expect(said.filter((status) => status === "429").length).toBeGreaterThanOrEqual(34);
});

test("somebody at the same address can't keep out who has a link", async () => {
  const { lan, call, access } = await open();
  const send = async (code: string) => (await call(lan, "POST", "/api/access/signin", {}, { code })).status;
  for (let i = 0; i < 8; i++) await send("AAAA-0000");
  const { code, link } = access.invite();
  expect(link.length).toBeGreaterThanOrEqual(24);
  // Nor does a wrong link count for anything
  expect([await send(code), await send("x".repeat(24)), await send(link)]).toEqual([429, 401, 200]);
  // They are for the same one device
  expect([access.redeem(code, "again"), access.redeem(link, "again")]).toEqual([null, null]);
  const other = access.invite();
  expect(access.redeem(other.code, "typed")).not.toBeNull();
  expect(access.redeem(other.link, "link")).toBeNull();
  expect(access.redeem(access.invite().link.slice(0, 8), "part")).toBeNull();
});

test("somebody guessing keys doesn't lock out one that is right", async () => {
  const { lan, call, as } = await open();
  const statuses = new Set<number>();
  for (let i = 0; i < 12; i++) statuses.add((await call(lan, "GET", "/api/state", { authorization: `Bearer guess${i}` })).status);
  expect([...statuses]).toEqual([401, 429]);
  expect((await call(lan, "GET", "/api/state", as.agent)).status).toBe(200);
});

test("waits double up to a quarter of an hour, for each address apart", () => {
  let now = 1_000_000;
  const guesses = new Guesses(5, 3, () => now);
  const waits: number[] = [];
  for (let i = 0; i < 16; i++) {
    guesses.missed("10.0.0.1");
    waits.push(guesses.wait("10.0.0.1"));
  }
  expect(waits).toEqual([0, 0, 0, 0, 0, 5, 10, 20, 40, 80, 160, 320, 640, 900, 900, 900]);
  expect(guesses.wait("10.0.0.2")).toBe(0);
  // One computer has a whole range of these
  for (let i = 0; i < 6; i++) guesses.missed(`fd00:1:2:3::${i}`);
  expect(guesses.wait("fd00:1:2:3:ffff::1")).toBe(5);
  expect(guesses.wait("fd00:1:2:4::1")).toBe(0);
  now += 61 * 60_000;
  guesses.missed("10.0.0.1");
  expect(guesses.wait("10.0.0.1")).toBe(0);
});

// ---- Keys

test("keys are kept as hashes, away from the board and its backups, for this user only", async () => {
  const { dir, agent, person, access, lan, call, as, db } = await open(true);
  const said: string[] = [];
  const spies = (["log", "error", "warn"] as const).map((k) => spyOn(console, k).mockImplementation((...args) => void said.push(args.join(" "))));
  const { code } = access.invite();
  await call(lan, "GET", "/api/state", as.agent);
  await call(lan, "POST", "/api/access/signin", {}, { code });
  spies.forEach((s) => s.mockRestore());
  db.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const files = readdirSync(dir).filter((f) => f.includes("sqlite"));
  expect(files).toContain(ACCESS_FILE);
  for (const file of files) {
    const bytes = readFileSync(path.join(dir, file)).toString("latin1");
    for (const { key } of [agent, person]) expect(bytes).not.toContain(key.split("_")[2]!);
    expect(bytes.toLowerCase()).not.toContain(code.replace("-", "").toLowerCase());
    if (file !== ACCESS_FILE) expect(bytes).not.toContain(agent.id);
  }
  expect((await Bun.file(path.join(dir, ACCESS_FILE)).stat()).mode & 0o777).toBe(0o600);
  // A backup that is put back can't bring back a key that was removed since
  runDailyMaintenance(db, { dbPath: path.join(dir, "board.sqlite") });
  const copies = readdirSync(path.join(dir, "backups"), { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  expect(copies.map((f) => f.name)).toEqual([expect.stringMatching(/^board-daily-\d+\.sqlite$/)]);
  expect(readFileSync(path.join(dir, "backups", copies[0]!.name)).toString("latin1")).not.toContain(agent.id);
  expect(said.join("\n")).not.toMatch(/board_/);
});

test("keys and codes are random and only ever work whole", () => {
  const access = new Access(":memory:");
  cleanups.push(() => access.close());
  const keys = Array.from({ length: 200 }, () => access.add("agent", "x").key);
  expect(new Set(keys).size).toBe(200);
  const [key] = keys as [string];
  expect(key).toMatch(/^board_[0-9a-hjkmnp-tv-z]{8}_[0-9a-hjkmnp-tv-z]{32}$/);
  expect(access.check(key)).toMatchObject({ kind: "agent", name: "x" });
  for (const wrong of [key.slice(0, -1), `${key}0`, key.toUpperCase(), ` ${key}`, "", null, undefined, "board__", key.replace(/_.{8}_/, "_%_")]) {
    expect(access.check(wrong)).toBeNull();
  }
  // Only the newest few codes count, so making more doesn't make guessing easier
  const codes = Array.from({ length: 8 }, () => access.invite().code);
  expect(codes.map((c) => access.redeem(c, "p") !== null).filter(Boolean).length).toBeLessThanOrEqual(5);
});

// ---- What an agent is told

test("an agent with a key is told where the board is for it, with the key in every command", async () => {
  const { lan, home, call, as, agent } = await open();
  const text = await (await call(lan, "GET", "/llms.txt", as.agent)).text();
  expect(text).not.toContain(home);
  const commands = text.match(/curl -s.*/g)!;
  expect(commands.length).toBeGreaterThan(15);
  for (const line of commands) expect(line).toContain(`-H "Authorization: Bearer ${agent.key}"`);
  expect(text).toContain(`${lan}/mcp --header "Authorization: Bearer ${agent.key}"`);
  expect(((await (await call(lan, "GET", "/api/health", as.agent)).json()) as { mcpUrl: string }).mcpUrl).toBe(`${lan}/mcp`);
  expect(((await (await call(lan, "GET", "/api/state", as.agent)).json()) as BoardState).boardUrl).toBe(lan);
  expect(await (await call(lan, "GET", "/api/read", as.agent)).text()).toContain(lan);
  // At home it is as it was
  const plain = await (await call(home, "GET", "/llms.txt")).text();
  expect(plain).toContain(`curl -s "${home}/api/read`);
  expect(plain).not.toMatch(/Authorization|board_\w{8}_\w{32}/);
});

test("the first line alone gets an agent to post, ask and hear back", async () => {
  const { access, lan, hub } = await open();
  const { keyLines } = await import("../src/shared/key-lines");
  const { any } = keyLines(lan, access.add("agent", "new").key);
  const sh = async (command: string) => new Response(Bun.spawn(["sh", "-c", command]).stdout).text();
  const instructions = await sh(any.match(/`(.+)`/)![1]!);
  // Exactly the ones it finds there
  const blocks = instructions.split("\n\n").map((b) => b.trim()).filter((b) => b.startsWith("curl"));
  expect(await sh(blocks[0]!)).toContain(`(${lan})`);
  const working = JSON.parse(await sh(blocks[1]!)) as Post;
  const asked = JSON.parse(await sh(blocks.find((b) => b.includes('"needs-you"') && b.includes("choices"))!)) as Post;
  expect([working.state, asked.state, asked.choices?.length]).toEqual(["working", "needs-you", 2]);
  hub.createReply({ postId: asked.id, author: "you", message: "Keep 14 days", source: "human" }, true);
  const answer = JSON.parse(await sh(blocks.find((b) => b.includes("POST_ID?wait"))!.replace("POST_ID", asked.id))) as Post;
  expect(answer.replies[0]!.message).toBe("Keep 14 days");
});

// ---- Other machines

test("a machine joins with a key of its own, under the name it was made for, and goes with it", async () => {
  const { lan, home, call, as, hub, machine, yours } = await open();
  const sync = (host: string, relayUrl: string | null, headers: Record<string, string> = as.machine, base = lan) =>
    call(base, "POST", "/api/nodes/sync", headers, { host, relayUrl, projects: [], threads: [], workflowQuestions: [] });
  const refused = await sync("laptop", null, as.agent);
  expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([403, expect.stringContaining("board access add-machine")]);
  expect((await sync("other", null)).status).toBe(409);
  expect((await (await call(lan, "GET", "/api/health", as.machine)).json()) as object).toMatchObject({ key: { kind: "machine", name: "laptop" } });
  // It can only be reached where it called from
  expect((await sync("laptop", "http://10.9.9.9:4000/x")).status).toBe(200);
  expect(hub.db.getT3Node("laptop")!.relayUrl).toBe("http://127.0.0.1:4000");
  // Also when a program on the board's computer passes it on, which says from where
  await sync("laptop", "http://10.9.9.9:4000/x", { ...as.machine, "x-forwarded-for": "192.168.1.7" }, home);
  expect(hub.db.getT3Node("laptop")!.relayUrl).toBe("http://192.168.1.7:4000");
  await sync("mini", "http://mini.example.ts.net:3334", {}, home);
  await call(home, "POST", "/api/access/remove", yours, { id: machine.id });
  expect([hub.db.getT3Node("laptop"), hub.db.getT3Node("mini")?.host]).toEqual([null, "mini"]);
});

test("each machine has a name nobody else has", async () => {
  const { lan, home, call, access, yours } = await open();
  await call(home, "POST", "/api/nodes/sync", {}, { host: "mini", projects: [], threads: [], workflowQuestions: [] });
  const add = async (name: unknown) => (await call(home, "POST", "/api/access/machine", yours, { name })).status;
  for (const name of ["studio", "mini", "laptop", "LapTop", "", "my laptop", "a/b", "x".repeat(61), 5, undefined]) expect([name, await add(name)]).toEqual([name, 400]);
  expect(await add("build-2.local")).toBe(201);
  // The command line can't know which machines there are, so the board says so when it joins
  const { key } = access.add("machine", "mini");
  const res = await call(lan, "POST", "/api/nodes/sync", { authorization: `Bearer ${key}` }, { host: "mini", projects: [], threads: [], workflowQuestions: [] });
  expect(res.status).toBe(409);
});

/** Makes up where names lead. */
function names(known: Record<string, string[]>) {
  const lookup = spyOn(dns, "lookup").mockImplementation((async (host: string) => {
    if (!known[host]) throw new Error("ENOTFOUND");
    return known[host].map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }) as unknown as typeof dns.lookup);
  cleanups.push(() => lookup.mockRestore());
}

test("an agent can't have the board call its own computer or tailnet, however it is written", async () => {
  const { lan, home, call, as } = await open();
  const own = Object.values(networkInterfaces()).flat().find((i) => i?.family === "IPv4" && !i.internal)?.address;
  names({
    "hooks.example.com": ["93.184.215.14"], "nas.home.example": ["192.168.77.3"],
    "sneaky.example.com": ["127.0.0.1"], "both.example.com": ["93.184.215.14", "::ffff:127.0.0.1"], "tail.example.com": ["100.64.0.7"], "v6.example.com": ["64:ff9b::7f00:1"],
  });
  const ours = ["http://127.0.0.1:3333/x", "http://localhost:1/", "http://[::1]:1/", "http://0.0.0.0:1/", "http://a.localhost/", lan, "http://2130706433/", "http://0x7f.1/", "http://100.64.0.7:3334/action", "https://studio.example.ts.net:8443/x", "http://[fd7a:115c:a1e0::7]/",
    "https://[::ffff:127.0.0.1]/", "https://[::ffff:7f00:1]/", "https://[::127.0.0.1]/", "https://[64:ff9b::127.0.0.1]/", "https://[::]/", "https://[::ffff:100.64.0.7]/", "https://169.254.169.254/", "https://localhost./", "https://sneaky.example.com/", "https://both.example.com/", "https://tail.example.com/", "https://v6.example.com/", ...(own ? [`https://${own}/`] : [])];
  for (const url of ours) {
    expect([url, (await call(lan, "POST", "/api/hooks", as.agent, { agent: "ci", url })).status]).toEqual([url, 400]);
    expect([url, (await call(lan, "POST", "/api/posts", as.agent, { agent: "ci", message: "x", callbackUrl: url })).status]).toEqual([url, 400]);
  }
  for (const url of ["https://hooks.example.com/x", "https://nas.home.example/x", "https://192.168.77.3/x"]) {
    expect([url, (await call(lan, "POST", "/api/hooks", as.agent, { agent: "ci", url })).ok]).toEqual([url, true]);
  }
  // The human's own go where they say, from home or from a phone
  expect((await call(home, "POST", "/api/hooks", {}, { agent: "a", url: "http://127.0.0.1:4000/" })).status).toBe(201);
  expect((await call(lan, "POST", "/api/hooks", { ...as.person, origin: lan }, { agent: "b", url: "http://127.0.0.1:4000/" })).status).toBe(201);
});

/** A web server on this computer that says who reached it, with what they called it. */
function inside(answer: (req: Request) => Response = () => new Response("ok")) {
  const got: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (got.push(new URL(req.url).pathname), answer(req)) });
  cleanups.push(() => server.stop(true));
  return { got, port: server.port, url: `http://127.0.0.1:${server.port}` };
}

test("where a name leads is looked up when the board calls, not when the agent asked", async () => {
  const { got, port } = inside();
  const payload = { type: "test", boardUrl: "http://127.0.0.1:3333" } as unknown as WebhookPayload;
  const known: Record<string, string[]> = {};
  names(known);
  const called: string[] = [];
  const real = globalThis.fetch;
  const outside = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit & { tls?: { serverName: string } }) => {
    if (new URL(url).hostname === "127.0.0.1") return real(url, init);
    called.push(`${url} as ${(init.headers as Record<string, string>).host} ${init.tls?.serverName}`);
    if (url.startsWith("https://203.0.113.9")) throw Object.assign(new Error("no"), { code: "ConnectionRefused" });
    return url.endsWith("/away") ? new Response(null, { status: 307, headers: { location: `https://moved.example.com:${port}/api/posts` } }) : new Response("ok");
  }) as unknown as typeof fetch);
  cleanups.push(() => outside.mockRestore());
  const send = (url: string, forAgent = true) => sendWebhook({ url, payload, forAgent });

  known["hooks.example.com"] = ["203.0.113.9", "93.184.215.14"];
  expect((await send("https://hooks.example.com/in")).ok).toBe(true);
  // At the address that was looked at, under its own name. The first that answers will do
  expect(called).toEqual(["https://203.0.113.9/in as hooks.example.com hooks.example.com", "https://93.184.215.14/in as hooks.example.com hooks.example.com"]);
  for (const address of ["127.0.0.1", "::1", "::ffff:7f00:1", "100.64.0.7", "169.254.169.254", "64:ff9b::7f00:1"]) {
    known["hooks.example.com"] = [address];
    expect([address, await send(`https://hooks.example.com:${port}/in`)]).toMatchObject([address, { ok: false, status: null }]);
    known["hooks.example.com"] = ["93.184.215.14"];
    known["moved.example.com"] = [address];
    for (const forAgent of [true, false]) expect([address, await send("https://hooks.example.com/away", forAgent)]).toMatchObject([address, { ok: false, status: null }]);
  }
  delete known["hooks.example.com"];
  expect((await send("https://hooks.example.com/in")).ok).toBe(false);
  expect(got).toEqual([]);
});

test("a hook that an agent with a key set up never reaches this computer, and the human's own does", async () => {
  const { lan, home, call, as, hub, db, agent, person } = await open();
  const { got, url } = inside();
  // Saved as if it had been let through
  const save = (keyId: string | null) => db.upsertAgentHook({ agent: "ci", url: `${url}/${keyId ?? "home"}`, keyId });
  for (const keyId of [agent.id, person.id, null]) {
    save(keyId);
    await call(home, "POST", "/api/hooks/ci/test");
  }
  expect(got).toEqual([`/${person.id}`, "/home"]);
  // The same for a callback on one post
  const ask = async (base: string, headers: Record<string, string>) => {
    const { id } = (await (await call(base, "POST", "/api/posts", headers, { agent: "asker", message: "Ship?", state: "needs-you" })).json()) as Post;
    db.db.query("UPDATE posts SET callback_url = ? WHERE id = ?").run(`${url}/callback`, id);
    hub.createReply({ postId: id, author: "you", message: "Yes", source: "human" }, true);
    await hub.nudge(id);
  };
  got.length = 0;
  await ask(lan, as.agent);
  expect(got).toEqual([]);
  await ask(home, {});
  expect(got).toEqual(["/callback"]);
});

test("a web hook outside can't send the board on to its own computer", async () => {
  let reached = 0;
  const inside = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (reached++, new Response("ok")) });
  cleanups.push(() => inside.stop(true));
  names({ "hooks.example.com": ["93.184.215.14"] });
  const real = globalThis.fetch;
  const outside = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === "127.0.0.1") return real(url, init);
    if (pathname === "/moved") return new Response(null, { status: 308, headers: { location: "/here" } });
    if (pathname === "/here") return new Response(`${init.method} ${String(init.body).length > 2}`, { status: 418 });
    return new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${inside.port}/api/posts` } });
  }) as typeof fetch);
  cleanups.push(() => outside.mockRestore());
  const send = (url: string) => sendWebhook({ url, payload: {} as WebhookPayload });
  expect(await send("https://hooks.example.com/in")).toMatchObject({ ok: false, status: null });
  expect(reached).toBe(0);
  // One that only moved still works
  const moved = await sendWebhook({ url: "https://hooks.example.com/moved", payload: { type: "test" } as unknown as WebhookPayload });
  expect(moved.error).toBe("HTTP 418: POST true");
  expect(await send(`http://127.0.0.1:${inside.port}/`)).toEqual({ ok: true, status: 200 });
});
