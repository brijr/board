/** Board only opens as a page of its own, at each address it answers on. */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startBoardServer } from "../src/server/index";
import { OwnNames } from "../src/server/own-names";
import { PeerLookup, peersIn } from "../src/server/peers";
import { onePage } from "../src/server/web";
import { png } from "./png";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

/** Board on this computer, on a second address for a part of it, and on another network. */
async function open(built = true) {
  const dir = mkdtempSync(path.join(tmpdir(), "board-frames-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  if (built) {
    const page = `<link rel="stylesheet" href="/styles.css" /><script type="module" src="/main.js"></script>`;
    for (const [name, text] of Object.entries({ "index.html": page, "main.js": "1", "styles.css": "a{}", "sw.js": "1", "icon.svg": "<svg/>" })) await Bun.write(path.join(dir, name), text);
  }
  const peers = new PeerLookup(async () => peersIn({ Self: { DNSName: "studio.example.ts.net.", TailscaleIPs: ["100.64.0.1"] } }));
  const running = startBoardServer({
    port: 0, dbPath: ":memory:", hubHost: "studio", maintenance: false, webDir: dir, peers, names: new OwnNames(peers, async () => []),
    scopedListeners: [{ name: "work", port: 0, hosts: ["laptop"], repos: ["os"] }],
    network: { port: 0, find: async () => ["127.0.0.1"], unnamed: true },
  });
  cleanups.push(running.stop);
  await running.network!.ready;
  const lan = running.network!.addresses()[0]!;
  const { key } = running.access.add("person", "phone");
  return {
    ...running, lan,
    addresses: { home: `http://127.0.0.1:${running.server.port}`, part: `http://127.0.0.1:${running.scoped[0]!.server.port}`, lan },
    signedIn: { cookie: `board-${new URL(lan).port}=${key}` },
  };
}

/** What a browser goes by. */
const saysSo = (res: Response) => [res.headers.get("x-frame-options"), /(^|[;,] *)frame-ancestors 'none'($|[;,])/.test(res.headers.get("content-security-policy") ?? "")];
const ONLY_ALONE = ["DENY", true];

test("every page says so, at every address", async () => {
  const b = await open();
  const image = b.db.saveImage(png(4, 4), { mime: "image/png", width: 4, height: 4 } as never);
  const pages: Array<[string, number]> = [
    ["/", 200], ["/index.html", 200], ["/app.html", 200], ["/icon.svg", 200], ["/llms.txt", 200], ["/nothing-here", 404],
    ["/api/state", 200], ["/api/nothing", 404], ["/api/t3/signin/back?state=x", 400],
  ];
  const headers = { ...b.signedIn, accept: "text/html", "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" };
  for (const [name, address] of Object.entries(b.addresses)) {
    for (const [page, status] of pages) {
      const res = await fetch(address + page, { headers });
      // Signing T3 in isn't there for only a part of the board
      expect([name, page, name === "part" && page.includes("/t3/") ? status : res.status, ...saysSo(res)]).toEqual([name, page, status, ...ONLY_ALONE]);
      await res.body?.cancel();
    }
  }
  // What was allowed there before is no less strict
  const picture = await fetch(`${b.addresses.home}/api/images/${image.id}`);
  expect([picture.status, ...saysSo(picture)]).toEqual([200, ...ONLY_ALONE]);
  expect(picture.headers.get("content-security-policy")).toContain("default-src 'none'");
});

test("so do the pages for somebody who isn't let in, a page that is unchanged, and a Board that isn't built", async () => {
  const b = await open();
  const out = await fetch(`${b.lan}/`, { headers: { accept: "text/html" } });
  expect([out.status, ...saysSo(out)]).toEqual([401, ...ONLY_ALONE]);
  expect(await out.text()).toContain("Sign in to Board");
  const refused = await fetch(`${b.addresses.home}/`, { headers: { host: "evil.example" } });
  expect([refused.status, ...saysSo(refused)]).toEqual([403, ...ONLY_ALONE]);

  const app = await fetch(`${b.addresses.home}/app.html`);
  const same = await fetch(`${b.addresses.home}/app.html`, { headers: { "if-none-match": app.headers.get("etag")! } });
  expect([same.status, ...saysSo(same)]).toEqual([304, ...ONLY_ALONE]);

  const empty = await fetch(`${(await open(false)).addresses.home}/`);
  expect([empty.status, ...saysSo(empty)]).toEqual([503, ...ONLY_ALONE]);
});

test("the live stream still runs", async () => {
  const b = await open();
  const res = await fetch(`${b.addresses.home}/api/events`, { headers: { accept: "text/event-stream" } });
  expect([res.status, res.headers.get("content-type"), ...saysSo(res)]).toEqual([200, expect.stringContaining("text/event-stream"), ...ONLY_ALONE]);
  const reader = res.body!.getReader();
  expect((await reader.read()).value!.length).toBeGreaterThan(0);
  await reader.cancel();
});

test("the page itself stays empty inside another one, also as the iPhone app keeps it", () => {
  const index = readFileSync(path.join(import.meta.dir, "../src/web/index.html"), "utf8");
  for (const page of [index, onePage(index, "", "start()")!]) {
    const [body = ""] = page.split("<body>").slice(1);
    const [, script = ""] = /<script>([\s\S]*?)<\/script>/.exec(body) ?? [];
    // Before the app starts, which does nothing without that element
    expect(body.indexOf(script)).toBeLessThan(body.indexOf(`<script type="module"`));
    expect(body.indexOf(`id="root"`)).toBeLessThan(body.indexOf(script));
    const left = (top: object | null) => {
      const ids = new Set(["root"]);
      const self = {};
      new Function("window", "document", script)({ self, top: top ?? self }, { getElementById: (id: string) => ids.has(id) && { remove: () => ids.delete(id) } });
      return [...ids];
    };
    expect([left(null), left({})]).toEqual([["root"], []]);
  }
});
