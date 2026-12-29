import { afterEach, expect, setSystemTime, test } from "bun:test";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sealed from "../ios/Tests/sealed.json";
import { loadAppleKey } from "../src/cli/config";
import { startBoardServer } from "../src/server";
import type { AppleKey } from "../src/shared/apple";
import { PeerLookup } from "../src/server/peers";
import { encryptPush } from "../src/server/push";
import { alertAnswers } from "../src/shared/alert";
import type { NeedsYouItem } from "../src/shared/types";
import { b64, decrypt, ecdh, keyPair, text } from "./sealed";
import { from, PHONE as YOUR_PHONE, tailnet, yourBrowser } from "./your-devices";

const TOPIC = "com.example.board";
const PHONE = `apple:${"a1".repeat(32)}`;
const phone = async () => ({
  keys: await keyPair(sealed.phone.publicKey, sealed.phone.privateKey),
  auth: b64(sealed.phone.auth),
});
const registration = {
  endpoint: PHONE,
  topic: TOPIC,
  keys: { p256dh: sealed.phone.publicKey, auth: sealed.phone.auth },
};

const stops: Array<() => unknown> = [];
afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop();
  setSystemTime();
});

interface Sent {
  server: string;
  path: string;
  headers: http2.IncomingHttpHeaders;
  payload: { aps: Record<string, unknown>; sealed: string };
}

/** Stands in for one of Apple's servers. `answer` says what it makes of a notification. */
async function fakeApple(server: string, sent: Sent[], answer: (sent: Sent) => [number, string?] = () => [200]) {
  const listening = http2.createServer();
  listening.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => (body += chunk));
    stream.on("end", () => {
      const got = { server, path: String(headers[":path"]), headers, payload: JSON.parse(body) };
      sent.push(got);
      const [status, reason] = answer(got);
      stream.respond({ ":status": status });
      stream.end(reason ? JSON.stringify({ reason }) : "");
    });
  });
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  stops.push(() => listening.close());
  return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
}

async function appleKey(): Promise<{ apple: AppleKey; publicKey: CryptoKey }> {
  const ecdsa = { name: "ECDSA", namedCurve: "P-256" };
  const pair = (await crypto.subtle.generateKey(ecdsa, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  const key = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
  return { apple: { key, keyId: "ABC123DEFG", team: "TEAM123456" }, publicKey: pair.publicKey };
}

async function board(answer?: (sent: Sent) => [number, string?], peers?: PeerLookup) {
  const sent: Sent[] = [];
  const inBrowser: string[] = [];
  const { apple, publicKey } = await appleKey();
  const servers: [string, string] = [
    await fakeApple("production", sent, answer),
    await fakeApple("sandbox", sent, answer),
  ];
  const browsers = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      inBrowser.push(new URL(req.url).pathname);
      return new Response(null, { status: 201 });
    },
  });
  stops.push(() => browsers.stop(true));
  const running = startBoardServer({
    port: 0,
    dbPath: ":memory:",
    hubHost: "studio",
    peers: peers ?? new PeerLookup(async () => new Map([
      ["100.64.0.1", { name: "iphone", self: false }],
      ["100.64.0.2", { name: "laptop", self: false }],
      ["100.64.0.9", { name: "", self: false }],
    ])),
    push: { allow: (u) => u.port === String(browsers.port), apple, appleServers: servers, tidyMs: 20 },
    scopedListeners: [{ name: "team", port: 0, repos: ["shop"], hosts: ["mbp"] }],
  });
  stops.push(() => running.stop());
  const at = (port: number | undefined) => async (method: string, path: string, body?: unknown, ip?: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(ip && { "x-forwarded-for": ip }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const call = at(running.server.port);
  return {
    running,
    call,
    scoped: at(running.scoped[0]!.server.port),
    sent,
    inBrowser,
    publicKey,
    browser: `http://127.0.0.1:${browsers.port}`,
    register: (over: object = {}, ip = "100.64.0.1") => call("POST", "/api/push/subscription", { ...registration, ...over }, ip),
    ask: async (over: object = {}) =>
      (await call("POST", "/api/posts", { agent: "claude", host: "mbp", repo: "shop", message: "Ship it?", choices: ["Yes", "No"], state: "needs-you", ...over })).body.id as string,
  };
}

async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
}

const read = async ({ payload }: Sent) => {
  const { keys, auth } = await phone();
  return JSON.parse(await decrypt(new Uint8Array(Buffer.from(payload.sealed, "base64")), keys, auth));
};

test("Board scrambles a notification into what the iPhone app is tested to read", async () => {
  const made = await encryptPush(
    JSON.stringify(sealed.message),
    { p256dh: sealed.phone.publicKey, auth: sealed.phone.auth },
    { salt: b64(sealed.mac.salt), keys: await keyPair(sealed.mac.publicKey, sealed.mac.privateKey) }
  );
  expect(text(made)).toBe(sealed.sealed);
});

test("a question goes to Apple signed, scrambled, and with what it takes to answer it", async () => {
  const b = await board();
  expect((await b.call("GET", "/api/push")).body.app).toBe(true);
  expect((await b.register()).status).toBe(201);
  const id = await b.ask({ message: "Ship the secret plan?" });
  await until(() => b.sent.length === 1);

  const [{ server, path, headers, payload }] = b.sent as [Sent];
  expect(server).toBe("production");
  expect(path).toBe(`/3/device/${"a1".repeat(32)}`);
  expect(headers).toMatchObject({ "apns-topic": TOPIC, "apns-push-type": "alert", "apns-priority": "10" });
  expect(Number(headers["apns-expiration"]) * 1000).toBeGreaterThan(Date.now());

  const [h, c, s] = headers.authorization!.replace(/^bearer /, "").split(".") as [string, string, string];
  expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "ES256", kid: "ABC123DEFG" });
  const claims = JSON.parse(Buffer.from(c, "base64url").toString());
  expect(claims.iss).toBe("TEAM123456");
  expect(Math.abs(claims.iat - Date.now() / 1000)).toBeLessThan(60);
  const ecdsa = { name: "ECDSA", hash: "SHA-256" };
  expect(await crypto.subtle.verify(ecdsa, b.publicKey, b64(s), Buffer.from(`${h}.${c}`))).toBe(true);

  // Apple learns that there is a question, and nothing else
  expect(payload.aps).toMatchObject({ alert: { title: "Board", body: "Has a question for you." }, "mutable-content": 1 });
  expect(Object.keys(payload).sort()).toEqual(["aps", "sealed"]);

  const message = await read(b.sent[0]!);
  expect(message).toEqual({
    title: "shop: claude",
    body: "Ship the secret plan?\nYes / No",
    item: `post:${id}`,
    count: 1,
    tag: expect.any(String),
    open: [message.tag],
    answers: {
      to: { kind: "post", postId: id, resolve: true, seen: { replies: [], open: true } },
      choices: ["Yes", "No"],
      unlock: false,
    },
  });
  // The app is tested against the same shape
  const shape = (value: any): any =>
    Array.isArray(value) ? "list" : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)])) : typeof value;
  expect(shape(message)).toEqual(shape(sealed.message));
});

test("which buttons a question gets", () => {
  const post = { kind: "post", postId: "p", replies: [], choices: ["Ship it", "Hold"] };
  const t3 = { kind: "t3-request", host: "mbp", threadId: "t", requestKind: "waiting", choices: [] };
  const answers = (item: object, show?: boolean) => {
    const got = alertAnswers(item as NeedsYouItem, show);
    return got && [got.to.kind, got.choices, got.unlock];
  };
  expect(answers(post)).toEqual(["post", ["Ship it", "Hold"], false]);
  expect(answers({ ...post, choices: [] })).toEqual(["post", [], false]);
  // One button is one answer
  expect(answers({ ...post, multiSelect: true })).toEqual(["post", [], false]);
  expect(answers({ kind: "t3-question", host: "mbp", runId: "r", waitName: "w", choices: ["Go"] })).toEqual(["t3-question", ["Go"], false]);
  // Goes straight into a T3 thread
  expect(answers(t3)).toEqual(["t3-request", [], true]);
  // T3 only takes approvals itself
  expect(answers({ ...t3, requestKind: "command" })).toBeNull();
  // Nobody answers what they can't see
  expect(answers(post, false)).toBeNull();
});

test("a question that is hidden from notifications is hidden here too", async () => {
  const b = await board();
  await b.register({ showQuestion: false });
  await b.ask({ message: "Ship the secret plan?" });
  await until(() => b.sent.length === 1);
  const message = await read(b.sent[0]!);
  expect(message).toMatchObject({ title: "Board · Needs you", answers: null });
  expect(JSON.stringify(message)).not.toContain("secret");
});

test("only the app can register as one, and only where there is a key", async () => {
  const b = await board();
  for (const over of [
    { endpoint: "apple:xyz" },
    { endpoint: `apple:${"a1".repeat(32)}/../../x` },
    { endpoint: "a1".repeat(32) },
    { topic: undefined },
    { topic: "com.example.board\r\nx: y" },
    { keys: { p256dh: "AAAA", auth: sealed.phone.auth } },
  ]) {
    expect((await b.register(over)).status).toBe(400);
  }
  expect(b.running.db.listPushSubscriptions()).toHaveLength(0);

  const keyless = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  stops.push(() => keyless.stop());
  const base = `http://127.0.0.1:${keyless.server.port}`;
  expect(((await (await fetch(`${base}/api/push`)).json()) as { app: boolean }).app).toBe(false);
  const refused = await fetch(`${base}/api/push/subscription`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(registration),
  });
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { error: string }).error).toContain("key from Apple");
});

test("the restricted listener can neither register an app nor see what waits", async () => {
  const b = await board();
  const before = await b.ask({ repo: "private", message: "Ship the secret plan?" });
  // Not even for a repo it is allowed to see
  await b.ask({ message: "Ship the secret plan?" });
  for (const [method, path, body] of [
    ["GET", "/api/push"],
    ["GET", "/api/push/waiting"],
    ["POST", "/api/push/subscription", registration],
    ["DELETE", "/api/push/subscription", registration],
    ["POST", "/api/push/test", registration],
  ] as const) {
    const { status, body: said } = await b.scoped(method, path, body, "100.64.0.1");
    expect(status).toBe(403);
    expect(JSON.stringify(said)).not.toContain(before);
    expect(JSON.stringify(said)).not.toContain("secret");
  }
  expect(b.running.db.listPushSubscriptions()).toHaveLength(0);

  // It can't touch one that the full board has either
  await b.register();
  expect((await b.scoped("DELETE", "/api/push/subscription", registration)).status).toBe(403);
  expect(b.running.db.listPushSubscriptions()).toHaveLength(1);
});

test("a phone with the app and the web app buzzes once, unless Apple turns it down", async () => {
  let answer: [number, string?] = [200];
  const b = await board(() => answer);
  const web = (name: string) => ({ endpoint: `${b.browser}/${name}`, topic: undefined });
  await b.register(web("phone"));
  await b.register(web("laptop"), "100.64.0.2");
  // From before Board knew whose it was
  await b.register(web("unknown"), "");
  await b.register();

  await b.ask({ topic: "One" });
  await until(() => b.sent.length === 1 && b.inBrowser.length === 2);
  await Bun.sleep(50);
  expect(b.inBrowser.sort()).toEqual(["/laptop", "/unknown"]);

  answer = [500, "InternalServerError"];
  b.inBrowser.length = 0;
  await b.ask({ topic: "Two" });
  await until(() => b.inBrowser.length === 3);
  expect(b.inBrowser).toContain("/phone");
});

test("a phone gets a new name from Apple and the old one is dropped", async () => {
  const b = await board();
  const endpoint = `apple:${"b2".repeat(32)}`;
  await b.register();
  await b.register({ endpoint });
  expect(b.running.db.listPushSubscriptions().map((s) => s.endpoint)).toEqual([endpoint]);

  // Also when the tailnet has no name for the phone, by the key it keeps
  await b.register({ endpoint: `apple:${"c3".repeat(32)}` }, "100.64.0.9");
  await b.register({ endpoint: `apple:${"d4".repeat(32)}` }, "100.64.0.9");
  expect(b.running.db.listPushSubscriptions().map((s) => s.endpoint)).toEqual([`apple:${"d4".repeat(32)}`]);
});

test("nobody's sign-ups take away those of your devices, neither the app's nor a browser's", async () => {
  const net = tailnet();
  net.nodes.theirs = net.node("nTheirs", "iphone", "iOS", "100.64.1.4", { DNSName: "iphone.other.ts.net.", UserID: 2 });
  const b = await board(undefined, net.peers);
  b.running.helper.used = true;
  const subscribe = async (as: Record<string, string>, over: object) => {
    const res = await fetch(`http://127.0.0.1:${b.running.server.port}/api/push/subscription`, {
      method: "POST", headers: { "content-type": "application/json", ...as }, body: JSON.stringify({ ...registration, ...over }),
    });
    expect(res.status).toBe(201);
  };
  const newKeys = async () => {
    const pair = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
    return { p256dh: text(await crypto.subtle.exportKey("raw", pair.publicKey)), auth: sealed.phone.auth };
  };
  let keys = await newKeys();
  const web = (name: string) => ({ endpoint: `${b.browser}/${name}`, topic: undefined, keys });
  const app = (n: number) => ({ endpoint: `apple:${n.toString(16).padStart(64, "0")}`, keys });
  const yours = from(b.running, YOUR_PHONE);
  const kept = () => b.running.db.listPushSubscriptions().map((s) => s.endpoint);

  // From before Board knew whose it was, with the name that Tailscale has for it
  b.running.db.savePushSubscription({ endpoint: `${b.browser}/before`, ...keys, device: "iphone" });
  await subscribe(yours, {});
  await subscribe(yours, web("phone"));
  await subscribe(yourBrowser(b.running), web("here"));
  const others = [
    from(b.running, "100.64.0.2"),
    // With the same name, on another tailnet
    from(b.running, "100.64.1.4"),
    // On Board's own computer, whatever it says
    {}, { "x-forwarded-for": YOUR_PHONE }, { ...yours, "x-board-helper": "guess" }, { ...yours, "x-real-ip": "100.64.0.2" },
  ];
  let n = 0;
  for (const other of others) {
    keys = await newKeys();
    for (let i = 0; i < 7; i++) {
      await subscribe(other, app(++n));
      await subscribe(other, web(`made-up-${n}`));
    }
  }
  expect(kept()).toEqual(expect.arrayContaining([PHONE, `${b.browser}/phone`, `${b.browser}/before`, `${b.browser}/here`]));
  // The laptop's few, and those that can't be told apart
  expect(kept()).toHaveLength(4 + 5 + 5);

  // A phone still replaces its own, and its browser stays quiet while the app has it
  await subscribe(yours, { endpoint: `apple:${"b2".repeat(32)}` });
  expect(kept()).not.toContain(PHONE);
  b.inBrowser.length = 0;
  await b.running.hub.push!.tell({ title: "New device", body: "Safari on laptop counts as you now." });
  expect(b.sent.map((s) => s.path)).toContain(`/3/device/${"b2".repeat(32)}`);
  expect(b.inBrowser).not.toContain("/phone");
  // Nor does an app that has its name take its place
  const mine = b.running.db.listPushSubscriptions().find((s) => s.topic === TOPIC && s.device === "iphone")!;
  b.running.db.savePushSubscription({ ...mine, endpoint: app(++n).endpoint });
  expect(kept()).toContain(mine.endpoint);
  for (let i = 0; i < 7; i++) await subscribe(yours, web(`phone-${i}`));
  expect(kept().filter((e) => e.includes("/phone"))).toHaveLength(5);
});

test("a browser only stays quiet when the app beside it had the alert, whatever signs up under its name", async () => {
  const b = await board(({ path }) => (path.includes("e5e5") ? [400, "BadDeviceToken"] : [200]));
  const laptop = "100.64.0.2";
  await b.register({ endpoint: `${b.browser}/laptop`, topic: undefined }, laptop);
  await b.register({ endpoint: `apple:${"e5".repeat(32)}` }, laptop);
  const tell = () => b.running.hub.push!.tell({ title: "New device", body: "Safari on laptop counts as you now." });
  await tell();
  expect([b.sent.length > 0, b.inBrowser]).toEqual([true, ["/laptop"]]);
  // Beside an app that has it, one that hasn't changes nothing
  await b.register({}, "100.64.0.1");
  await b.register({ endpoint: `${b.browser}/phone`, topic: undefined }, "100.64.0.1");
  b.running.db.savePushSubscription({ ...registration.keys, endpoint: `apple:${"e5".repeat(32)}`, topic: "com.example.other", device: "iphone" });
  b.inBrowser.length = 0;
  await tell();
  expect(b.inBrowser).toEqual(["/laptop"]);
});

test("a device of yours stays marked as yours when it signs up again without what Board knows it by", async () => {
  const b = await board();
  const base = `http://127.0.0.1:${b.running.server.port}`;
  const browser = yourBrowser(b.running);
  const subscribe = async (as: Record<string, string>, endpoint: string) => {
    const { p256dh } = registration.keys;
    const res = await fetch(`${base}/api/push/subscription`, {
      method: "POST", headers: { "content-type": "application/json", ...as }, body: JSON.stringify({ endpoint, keys: { p256dh, auth: sealed.phone.auth } }),
    });
    expect(res.status).toBe(201);
  };
  await subscribe(browser, `${b.browser}/mine`);
  await subscribe({ origin: base }, `${b.browser}/mine`);
  // As many as there is room for from that computer, and more
  for (let i = 0; i < 9; i++) await subscribe({ origin: base }, `${b.browser}/other-${i}`);
  expect(b.running.db.listPushSubscriptions().map((s) => s.endpoint)).toContain(`${b.browser}/mine`);
});

test("a device that is named isn't told", async () => {
  const b = await board();
  await b.register();
  await b.register({ endpoint: `${b.browser}/laptop`, topic: undefined }, "100.64.0.2");
  await b.running.hub.push!.tell({ title: "New device", body: "iphone counts as you now." }, "iphone");
  expect([b.sent.length, b.inBrowser]).toEqual([0, ["/laptop"]]);
});

test("the right one of Apple's servers is found and remembered, and a phone neither knows is dropped", async () => {
  let known = "sandbox";
  const b = await board(({ server }) => (server === known ? [200] : [400, "BadDeviceToken"]));
  await b.register();
  const testAlert = async () => (await b.call("POST", "/api/push/test", { endpoint: PHONE })).status;
  expect(await testAlert()).toBe(200);
  expect(await testAlert()).toBe(200);
  expect(b.sent.map((s) => s.server)).toEqual(["production", "sandbox", "sandbox"]);
  // Registering again doesn't forget it
  await b.register();
  expect(await testAlert()).toBe(200);
  expect(b.sent).toHaveLength(4);

  known = "neither";
  expect(await testAlert()).toBe(409);
  expect(b.running.db.listPushSubscriptions()).toHaveLength(0);
});

/** Ways in which Apple turns down a key without a word about the phone. */
const KEY_REFUSED: Array<[number, string]> = [
  [403, "BadEnvironmentKeyIdInToken"],
  [403, "InvalidProviderToken"],
  [403, "Forbidden"],
  [400, "TopicDisallowed"],
];

test("with a key for one server, a phone that server doesn't know is dropped", async () => {
  for (const refused of KEY_REFUSED) {
    const b = await board(({ server }) => (server === "production" ? [400, "BadDeviceToken"] : refused));
    await b.register();
    expect((await b.call("POST", "/api/push/test", { endpoint: PHONE })).status).toBe(409);
    expect(b.sent.map((s) => s.server)).toEqual(["production", "sandbox"]);
    expect(b.running.db.listPushSubscriptions()).toHaveLength(0);
  }
});

test("with a key for one server, a phone that works stays, and so does what is known about it", async () => {
  let keyFor = "production";
  let phoneAt = "production";
  const b = await board(({ server }) =>
    keyFor !== "both" && server !== keyFor ? [403, "BadEnvironmentKeyIdInToken"] : server === phoneAt ? [200] : [400, "BadDeviceToken"]
  );
  const testAlert = async () => {
    b.sent.length = 0;
    const { status } = await b.call("POST", "/api/push/test", { endpoint: PHONE });
    return [status, ...b.sent.map((s) => s.server)];
  };
  await b.register();
  expect(await testAlert()).toEqual([200, "production"]);
  expect(await testAlert()).toEqual([200, "production"]);

  // One from Xcode, known to work, when the key is changed for one that can't reach it
  phoneAt = "sandbox";
  keyFor = "both";
  expect(await testAlert()).toEqual([200, "production", "sandbox"]);
  keyFor = "production";
  expect(await testAlert()).toEqual([409, "sandbox"]);
  expect(b.running.db.listPushSubscriptions()).toMatchObject([{ endpoint: PHONE, sandbox: true }]);
  keyFor = "sandbox";
  expect(await testAlert()).toEqual([200, "sandbox"]);
});

test("nobody is dropped over a key that Apple turns down, or when it can't say", async () => {
  let production: [number, string?] = [200];
  let sandbox: [number, string?] = [200];
  const b = await board(({ server }) => (server === "production" ? production : sandbox));
  await b.register();
  const kept = async (reason: string) => {
    const { body } = await b.call("POST", "/api/push/test", { endpoint: PHONE });
    expect(body.error).toContain(reason);
    expect(b.running.db.listPushSubscriptions()).toMatchObject([{ endpoint: PHONE, sandbox: false }]);
  };
  for (const refused of [...KEY_REFUSED, [403, "ExpiredProviderToken"] as [number, string]]) {
    production = sandbox = refused;
    await kept(refused[1]);
  }
  // The other server may still know the phone
  production = [400, "BadDeviceToken"];
  for (const unsure of [[403, "ExpiredProviderToken"], [429, "TooManyProviderTokenUpdates"], [503, "ServiceUnavailable"]] as Array<[number, string]>) {
    sandbox = unsure;
    await kept(unsure[1]);
  }
  production = [200];
  expect((await b.call("POST", "/api/push/test", { endpoint: PHONE })).status).toBe(200);
});

test("an app that was removed is forgotten, and a refusal says why", async () => {
  let answer: [number, string?] = [403, "InvalidProviderToken"];
  const b = await board(() => answer);
  await b.register();
  const refused = await b.call("POST", "/api/push/test", { endpoint: PHONE });
  expect(refused.body.error).toContain("InvalidProviderToken");
  expect(b.running.db.listPushSubscriptions()).toHaveLength(1);
  answer = [410, "Unregistered"];
  await b.call("POST", "/api/push/test", { endpoint: PHONE });
  expect(b.running.db.listPushSubscriptions()).toHaveLength(0);
});

test("a question closed elsewhere takes its notification away, quietly and once", async () => {
  const b = await board();
  await b.register();
  const first = await b.ask({ topic: "One" });
  const second = await b.ask({ topic: "Two" });
  // They go out side by side, so the last one is only sure to come in last once the others have
  await until(() => b.sent.length === 2);
  await b.ask({ topic: "Three" });
  await until(() => b.sent.length === 3);
  const { tag } = await read(b.sent[2]!);

  // In one go, since what closes later than that is told separately
  for (const id of [first, second]) b.running.hub.resolvePost(id, "claude");
  await until(() => b.sent.length === 4);
  await Bun.sleep(60);
  expect(b.sent).toHaveLength(4);
  const quiet = b.sent[3]!;
  expect(quiet.payload.aps).toEqual({ "content-available": 1 });
  expect(quiet.headers).toMatchObject({ "apns-push-type": "background", "apns-priority": "5" });
  expect(await read(quiet)).toEqual({ count: 1, open: [tag] });
  expect((await b.call("GET", "/api/push/waiting")).body).toMatchObject({ count: 1, open: [tag] });
});

test("the widget gets the same questions as notifications do, the longest waiting first", async () => {
  const b = await board();
  await b.register();
  const first = await b.ask({ topic: "One", message: "Ship it?" });
  await b.ask({ topic: "Two", message: "Which ones?", choices: ["A", "B"], multiSelect: true });
  await until(() => b.sent.length === 2);
  const sent = await Promise.all(b.sent.map(read));
  const { body } = await b.call("GET", "/api/push/waiting");
  expect(body).toEqual({
    count: 2,
    open: sent.map((m) => m.tag),
    questions: sent.map(({ count, open, ...question }) => question),
  });
  expect(body.questions[0]).toMatchObject({ item: `post:${first}`, answers: { choices: ["Yes", "No"] } });

  // On the phone they are hidden from the lock screen, not from its owner
  await b.register({ showQuestion: false });
  expect((await b.call("GET", "/api/push/waiting")).body.questions[0].body).toContain("Ship it?");
});

test("an answer from a widget that is behind is turned down", async () => {
  const b = await board();
  const id = await b.ask();
  const [{ answers }] = (await b.call("GET", "/api/push/waiting")).body.questions;
  const { postId, resolve, seen } = answers.to;
  const origin = `http://127.0.0.1:${b.running.server.port}`;
  const answer = async (message: string, key: string) => {
    const res = await fetch(`${origin}/api/posts/${postId}/replies`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ key, message, author: "you", source: "human", resolve, seen }),
    });
    return { status: res.status, body: (await res.json()) as { error?: string } };
  };
  const newKey = (n: number) => Date.now().toString(36).padStart(9, "0") + `${n}`.repeat(16);

  // The same tap, sent again because no word came back
  const key = newKey(1);
  for (let i = 0; i < 2; i++) expect((await answer("Yes", key)).status).toBeLessThan(300);
  const late = await answer("No", newKey(2));
  expect(late.status).toBe(409);
  expect(late.body.error).toContain("Yes");
  expect(b.running.db.getPost(id)!.replies.map((r) => r.message)).toEqual(["Yes"]);
});

test("a long question still fits in what Apple carries", async () => {
  const b = await board();
  await b.register();
  const long = "語".repeat(300);
  await b.ask({ message: long, choices: Array.from({ length: 6 }, (_, i) => `${i}${long}`) });
  await until(() => b.sent.length === 1);
  expect(Buffer.byteLength(JSON.stringify(b.sent[0]!.payload))).toBeLessThanOrEqual(4096);
  const { body, answers } = await read(b.sent[0]!);
  expect(body.length).toBeGreaterThan(100);
  // It can still be answered in words
  expect(answers).toMatchObject({ choices: [], to: { kind: "post" } });
});

test("the key is read from the file Apple gave, and a wrong one is no reason to stop", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "board-apple-"));
  const before = process.env.BOARD_HOME;
  const said = console.error;
  stops.push(() => {
    rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.BOARD_HOME;
    else process.env.BOARD_HOME = before;
    console.error = said;
  });
  process.env.BOARD_HOME = dir;
  const lines: string[] = [];
  console.error = (line: string) => lines.push(line);
  writeFileSync(path.join(dir, "AuthKey_ABC123DEFG.p8"), "key");
  const load = (key: string, team = "TEAM123456") => loadAppleKey({ apple: { key, team } });

  expect(loadAppleKey({})).toBeUndefined();
  expect(lines).toEqual([]);
  expect(load("AuthKey_ABC123DEFG.p8")).toEqual({ key: "key", keyId: "ABC123DEFG", team: "TEAM123456" });
  expect(load("AuthKey_ABC123DEFG.p8", "nope")).toBeUndefined();
  expect(load("AuthKey_ZZZ123DEFG.p8")).toBeUndefined();
  expect(load("key.p8")).toBeUndefined();
  expect(lines).toHaveLength(3);
});

test("in quiet hours the app only gets the number, and once they are over one notification for all of it", async () => {
  const b = await board();
  await b.register();
  const now = Date.now();
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString().slice(11, 16);
  b.running.hub.setQuietHours({ on: true, from: at(-60), to: at(5), zone: "UTC" });
  const first = await b.ask({ message: "One?" });
  await until(() => b.sent.length === 1);
  await b.ask({ message: "Two?", repo: "docs" });
  await until(() => b.sent.length === 2);
  for (const [i, sent] of b.sent.entries()) {
    expect(sent.payload.aps).toEqual({ "content-available": 1 });
    expect(await read(sent)).toEqual({ count: i + 1, open: Array(i + 1).fill(expect.any(String)) });
  }

  for (const seconds of [0, 30, 60]) {
    setSystemTime(now + 6 * 60_000 + seconds * 1000);
    b.running.hub.tick();
  }
  await until(() => b.sent.length === 3);
  const { headers, payload } = b.sent[2]!;
  expect(payload.aps).toMatchObject({ sound: "default", "mutable-content": 1 });
  expect(headers["apns-collapse-id"]).toBe("quiet-hours");
  const { open, ...message } = await read(b.sent[2]!);
  // With a tag the app would take it for one question, and away again as soon as that isn't open
  expect(message).toEqual({ title: expect.stringMatching(/^2 questions from /), body: "shop and docs", item: `post:${first}`, count: 2, answers: null });
  expect(open).toHaveLength(2);

  // Word of a new device doesn't take its place
  await b.running.hub.push!.tell({ title: "New device", body: "iPhone" });
  expect(b.sent[3]!.headers).not.toHaveProperty("apns-collapse-id");
});
