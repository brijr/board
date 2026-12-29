import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sealed from "../ios/Tests/sealed.json";
import { configTrouble, loadConfig, relayFrom, saveConfig } from "../src/cli/config";
import { startBoardServer } from "../src/server";
import { PeerLookup } from "../src/server/peers";
import type { PushOptions } from "../src/server/push";
import { RELAY } from "../src/server/relay";
import { phoneKeys, type SentToApple, startRelay, TOKEN, TOPIC } from "./relay-service";
import { b64, decrypt, keyPair } from "./sealed";
import { boards, from } from "./your-devices";

const DAY = 24 * 3600_000;

const stops: Array<() => unknown> = [];
afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop();
  setSystemTime();
});

async function relay(answer?: Parameters<typeof startRelay>[0]) {
  const running = await startRelay(answer);
  stops.push(() => running.stop());
  return running;
}

const read = async ({ payload }: SentToApple) =>
  JSON.parse(
    await decrypt(
      new Uint8Array(Buffer.from(payload.sealed!, "base64")),
      await keyPair(sealed.phone.publicKey, sealed.phone.privateKey),
      b64(sealed.phone.auth)
    )
  );

const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));

async function until(done: () => boolean) {
  for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
}

/** A board, and browsers it can send to. */
function board(push: PushOptions, dbPath = ":memory:") {
  const inBrowser: string[] = [];
  const browsers = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      inBrowser.push(new URL(req.url).pathname);
      return new Response(null, { status: 201 });
    },
  });
  const running = startBoardServer({
    port: 0,
    dbPath,
    hubHost: "studio",
    peers: new PeerLookup(async () => new Map([["100.64.0.1", { name: "iphone", self: false }], ["100.64.0.2", { name: "laptop", self: false }]])),
    push: { allow: (u) => u.port === String(browsers.port), tidyMs: 20, againMs: [30, 60, 90], ...push },
  });
  stops.push(() => browsers.stop(true), () => running.stop());
  const call = async (method: string, path: string, body?: unknown, ip = "100.64.0.1") => {
    const res = await fetch(`http://127.0.0.1:${running.server.port}${path}`, {
      method,
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return {
    stop: () => running.stop(),
    db: running.db,
    hub: running.hub,
    call,
    inBrowser,
    register: (endpoint: string, more: object = {}, ip?: string) =>
      call("POST", "/api/push/subscription", { endpoint, topic: TOPIC, keys: phoneKeys, ...more }, ip),
    browser: (name: string, ip?: string) =>
      call("POST", "/api/push/subscription", { endpoint: `http://127.0.0.1:${browsers.port}/${name}`, keys: phoneKeys }, ip),
    ask: async (message = "Ship it?", more: object = {}) =>
      (await call("POST", "/api/posts", { agent: "claude", host: "mbp", repo: "shop", topic: message, message, choices: ["Yes", "No"], state: "needs-you", ...more })).body.id as string,
    phones: () => running.db.listPushSubscriptions().map((s) => s.endpoint),
  };
}

/** The app on a phone that has notifications on, with a board that has no key of its own. */
async function connected(answer?: Parameters<typeof startRelay>[0], dbPath?: string) {
  const service = await relay(answer);
  const b = board({ relay: service.address }, dbPath);
  const pass = (await service.pass(TOKEN)).body.pass as string;
  expect((await b.register(`relay:${pass}`)).status).toBe(201);
  service.sent.length = 0;
  return { service, b, pass };
}

test("a question goes through the service, which can't read it, to the phone, which can", async () => {
  const { service, b, pass } = await connected();
  const id = await b.ask("Ship the secret plan?");
  await until(() => service.sent.length === 1);
  const [sent] = service.sent as [SentToApple];

  expect(sent.path).toBe(`/3/device/${TOKEN}`);
  expect(sent.headers).toMatchObject({ "apns-topic": TOPIC, "apns-push-type": "alert", "apns-priority": "10" });
  expect(Object.keys(sent.payload).sort()).toEqual(["aps", "sealed"]);
  expect(sent.payload.aps).toEqual({
    alert: { title: "Board", body: "Has a question for you." },
    sound: "default",
    "mutable-content": 1,
    "content-available": 1,
  });
  const message = await read(sent);
  expect(message).toMatchObject({ body: "Ship the secret plan?\nYes / No", item: `post:${id}`, count: 1, open: [message.tag] });
  expect(sent.headers["apns-collapse-id"]).toBe(message.tag);

  const [h, c, s] = sent.headers.authorization!.replace(/^bearer /, "").split(".") as [string, string, string];
  expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "ES256", kid: "ABC123DEFG" });
  expect(JSON.parse(Buffer.from(c, "base64url").toString()).iss).toBe("TEAM123456");
  const how = { name: "ECDSA", hash: "SHA-256" };
  expect(await crypto.subtle.verify(how, service.publicKey, b64(s), Buffer.from(`${h}.${c}`))).toBe(true);

  // The board never learned what Apple calls the phone
  expect(JSON.stringify(b.db.listPushSubscriptions())).not.toContain(TOKEN);
  expect(Buffer.from(pass, "base64url").toString("hex")).not.toContain(TOKEN);

  // Closed somewhere else, it goes away quietly
  await b.call("POST", `/api/posts/${id}/resolve`, {});
  await until(() => service.sent.length === 2);
  expect(service.sent[1]!.payload.aps).toEqual({ "content-available": 1 });
  expect(service.sent[1]!.headers).toMatchObject({ "apns-push-type": "background", "apns-priority": "5", "apns-collapse-id": "tidy" });
  expect(await read(service.sent[1]!)).toEqual({ count: 0, open: [] });
});

test("a board says how it sends, in a way that an older app takes for no", async () => {
  const push = async (options: PushOptions) => {
    const { publicKey, ...rest } = (await board(options).call("GET", "/api/push")).body;
    return rest;
  };
  const apple = { key: "", keyId: "ABC123DEFG", team: "TEAM123456" };
  expect(await push({ relay: RELAY })).toEqual({ app: false, relay: "https://push.board.systems" });
  expect(await push({ apple })).toEqual({ app: true });
  expect(await push({})).toEqual({ app: false });

  // One that doesn't send this way takes no phone that would wait for nothing
  const pass = `relay:${"a".repeat(80)}`;
  const own = board({ apple });
  expect((await own.register(pass)).body.error).toContain("board.systems");
  const through = board({ relay: RELAY });
  expect((await through.register(`apple:${TOKEN}`)).body.error).toContain("no key from Apple");
  expect((await through.register(pass, { topic: undefined })).status).toBe(400);
  expect((await through.register("relay:../../x")).status).toBe(400);
  expect([...own.phones(), ...through.phones()]).toEqual([]);
});

test("which service a board uses", () => {
  const apple = { key: "AuthKey_ABC123DEFG.p8", team: "TEAM123456" };
  const said = spyOn(console, "error").mockImplementation(() => {});
  stops.push(() => said.mockRestore());
  expect(relayFrom({})).toBe(RELAY);
  // Whoever has a key of their own wants nobody in between, also when that key can't be read
  expect(relayFrom({ apple })).toBeUndefined();
  expect(relayFrom({ relay: false })).toBeUndefined();
  expect(relayFrom({ relay: true, apple })).toBe(RELAY);
  expect(relayFrom({ relay: "https://push.example.com/", apple })).toBe("https://push.example.com");
  expect(said).not.toHaveBeenCalled();
  expect(relayFrom({ relay: "http://push.example.com" })).toBeUndefined();
  expect(relayFrom({ relay: "push.example.com" })).toBeUndefined();
  expect(said).toHaveBeenCalledTimes(2);

  const dir = mkdtempSync(path.join(tmpdir(), "board-relay-"));
  const before = process.env.BOARD_HOME;
  stops.push(() => {
    rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.BOARD_HOME;
    else process.env.BOARD_HOME = before;
  });
  process.env.BOARD_HOME = dir;
  const file = path.join(dir, "config.json");
  expect([configTrouble(), relayFrom()]).toEqual([null, RELAY]);
  writeFileSync(file, `{ "relay": false }`);
  expect([configTrouble(), relayFrom()]).toEqual([null, undefined]);

  // Somebody with a key of their own forgot a comma. Nothing goes to the service, and nothing writes over it
  for (const damaged of [`{ "apple": { "key": "AuthKey_ABC123DEFG.p8" "team": "TEAM123456" } }`, "", "[]", "null"]) {
    writeFileSync(file, damaged);
    expect(relayFrom()).toBeUndefined();
    expect(configTrouble()).toBe(`${file} is damaged: it isn't valid JSON.`);
    expect(() => saveConfig({ ...loadConfig(), url: "https://studio.example.ts.net" })).toThrow("Repair it");
    expect(readFileSync(file, "utf8")).toBe(damaged);
  }
  rmSync(file);
  mkdirSync(file);
  expect(relayFrom()).toBeUndefined();
  expect(configTrouble()).toContain("can't be read");
});

test("a damaged config is said, and left as it is, by the board and by the commands that change it", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "board-relay-"));
  const file = path.join(dir, "config.json");
  const damaged = `{ "apple": { "key": "AuthKey_ABC123DEFG.p8" "team": "TEAM123456" } }`;
  writeFileSync(file, damaged);
  const run = (...args: string[]) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../bin/board.ts"), ...args], {
      env: { PATH: dir, HOME: dir, BOARD_HOME: dir, T3CODE_HOME: path.join(dir, "t3") },
      stdout: "pipe",
      stderr: "pipe",
    });
    stops.push(() => child.kill());
    return child;
  };
  stops.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const args of [["config", "set-url", "http://127.0.0.1:1"], ["network", "off"], ["join", "http://127.0.0.1:1"]]) {
    const child = run(...args);
    const said = await new Response(child.stderr).text();
    expect([await child.exited, said.trim()]).toEqual([1, `${file} is damaged: it isn't valid JSON. Repair it or move it away, then try again.`]);
  }

  const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = free;
  await free.stop(true);
  const child = run("up", "--port", String(port), "--no-tailscale", "--no-t3", "--no-prompt", "--service", "--db", path.join(dir, "board.sqlite"));
  const isUp = async () => (await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => null))?.ok;
  while (!(await isUp())) await Bun.sleep(50);
  const { relay } = (await (await fetch(`http://127.0.0.1:${port}/api/push`)).json()) as { relay?: string };
  expect(relay).toBeUndefined();
  child.kill();
  expect(await new Response(child.stderr).text()).toContain(`${file} is damaged`);
  expect(readFileSync(file, "utf8")).toBe(damaged);
}, 20_000);

test("a phone that is gone is forgotten, and a refusal says who said no", async () => {
  let answer: [number, string?] = [200];
  const { service, b, pass } = await connected(() => answer);
  const said = spyOn(console, "error").mockImplementation(() => {});
  stops.push(() => said.mockRestore());
  const testAlert = async () => (await b.call("POST", "/api/push/test", { endpoint: `relay:${pass}` })).body.error;
  expect(await testAlert()).toBeUndefined();
  const host = new URL(service.address).host;
  expect(b.db.listPushLogs(1)).toMatchObject([{ endpointHost: host, ok: true, status: 200 }]);

  answer = [403, "InvalidProviderToken"];
  expect(await testAlert()).toBe("Apple refused it (InvalidProviderToken).");
  service.limits.SENDERS.most = 0;
  expect(await testAlert()).toBe(`${host} refused it (TooManyFromHere).`);
  service.limits.SENDERS.most = 300;
  service.slow(null);
  service.down(true);
  expect(await testAlert()).toBe(`${host} refused it (502).`);
  service.down(false);
  expect(b.phones()).toHaveLength(1);

  answer = [410, "Unregistered"];
  expect(await testAlert()).toContain("Turn alerts off and on again");
  expect(b.phones()).toEqual([]);
});

test("somebody else at that address can't make a board forget its phones, or what it owes them", async () => {
  let status = 410;
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("Gone", { status }) });
  stops.push(() => other.stop(true));
  const said = spyOn(console, "error").mockImplementation(() => {});
  stops.push(() => said.mockRestore());
  const b = board({ relay: `http://127.0.0.1:${other.port}` });
  const endpoint = `relay:${"a".repeat(80)}`;
  await b.register(endpoint);
  expect((await b.call("POST", "/api/push/test", { endpoint })).status).toBe(409);
  expect(b.phones()).toEqual([endpoint]);
  // As Cloudflare says when the service is closed for a while
  status = 403;
  await b.ask("Is it on again?");
  await until(() => b.db.listPushLogs(9).length >= 3);
  expect(JSON.parse(b.db.getSetting("push-owed")!)).toHaveLength(1);
});

test("a phone with a new pass, or a key of its board's own, is there once", async () => {
  const service = await relay();
  const b = board({ relay: service.address, apple: { key: "", keyId: "ABC123DEFG", team: "TEAM123456" } });
  const { pass } = (await service.pass(TOKEN)).body;
  await b.register(`relay:${pass}`, { showQuestion: false });
  later(31 * DAY);
  const next = (await service.pass(TOKEN, { pass })).body.pass;
  // Also once the phone has another name on the tailnet
  expect((await b.register(`relay:${next}`, {}, "100.64.0.2")).status).toBe(201);
  expect(b.phones()).toEqual([`relay:${next}`]);
  await b.register(`apple:${TOKEN}`);
  expect(b.phones()).toEqual([`apple:${TOKEN}`]);
});

test("while the service is down Board tries again, until it is up or the question is closed", async () => {
  const { service, b } = await connected();
  const said = spyOn(console, "error").mockImplementation(() => {});
  stops.push(() => said.mockRestore());
  service.down(true);
  const first = await b.ask("One?");
  await until(() => service.asked >= 2);
  service.down(false);
  await until(() => service.sent.length === 1);
  expect(await read(service.sent[0]!)).toMatchObject({ item: `post:${first}`, count: 1 });

  service.down(true);
  const before = service.asked;
  const second = await b.ask("Two?");
  await until(() => service.asked > before);
  await b.call("POST", `/api/posts/${second}/resolve`, {});
  service.down(false);
  await Bun.sleep(150);
  // Only word that it is closed
  const after = await Promise.all(service.sent.slice(1).map(read));
  expect(after.length).toBeGreaterThan(0);
  expect(after.every((message) => message.title === undefined && message.count === 1)).toBe(true);

  // For as long as it takes
  service.down(true);
  const start = service.asked;
  await b.ask("Three?");
  await until(() => service.asked >= start + 8);
  const had = service.sent.length;
  service.down(false);
  await until(() => service.sent.length > had);
  expect(await read(service.sent[had]!)).toMatchObject({ title: expect.any(String), count: 2 });
  await Bun.sleep(300);
  expect(service.sent).toHaveLength(had + 1);
});

/** How many notifications it still has to send. One that is on its way isn't among them, and never sent again. */
const owed = ({ db }: { db: { getSetting(name: string): string | null } }) => JSON.parse(db.getSetting("push-owed") || "[]").length as number;

/** A board in a file, on which three questions were asked while the service was down. Then it stops. */
async function stoppedWhileDown() {
  const dir = mkdtempSync(path.join(tmpdir(), "bodo-owed-"));
  stops.push(() => rmSync(dir, { recursive: true, force: true }));
  const said = spyOn(console, "error").mockImplementation(() => {});
  stops.push(() => said.mockRestore());
  const file = path.join(dir, "board.db");
  const { service, b } = await connected(undefined, file);
  const heard = await b.ask("Zero?");
  await until(() => service.sent.length === 1);
  service.sent.length = 0;
  service.down(true);
  const ids = [await b.ask("One?"), await b.ask("Two?"), await b.ask("Three?", { state: "blocked" })];
  await until(() => service.asked >= 6 && owed(b.hub) === 3);
  b.stop();
  const again = () => board({ relay: service.address }, file);
  const items = async () => (await Promise.all(service.sent.map(read))).filter((m) => m.title).map((m) => m.item).sort();
  return { service, heard, ids: ids.map((id) => `post:${id}`), again, items };
}

test("a question the service couldn't take goes there once after Board was started again", async () => {
  const { service, ids, again, items } = await stoppedWhileDown();
  // It is still down the first time, and nobody opens the board
  const first = again();
  let asked = service.asked;
  first.hub.tick();
  await until(() => service.asked >= asked + 3 && owed(first.hub) === 3);
  first.stop();

  const second = again();
  await second.call("POST", `/api/posts/${ids[0]!.slice(5)}/resolve`, {});
  service.down(false);
  second.hub.tick();
  await until(() => service.sent.length >= 2);
  await Bun.sleep(300);
  expect(await items()).toEqual(ids.slice(1).sort());
  second.stop();

  service.sent.length = 0;
  asked = service.asked;
  const third = again();
  third.hub.tick();
  await Bun.sleep(300);
  expect(service.asked).toBe(asked);
});

test("after a start at night only what is urgent goes there, and the rest in the morning", async () => {
  const { service, ids, again, items } = await stoppedWhileDown();
  service.down(false);
  const b = again();
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString().slice(11, 16);
  b.hub.setQuietHours({ on: true, from: at(-60), to: at(5), zone: "UTC" });
  b.hub.tick();
  await until(() => service.sent.length >= 1);
  await Bun.sleep(300);
  expect(await items()).toEqual([ids[2]]);
  b.hub.setQuietHours({ on: false, from: at(-60), to: at(5), zone: "UTC" });
  await until(() => service.sent.length >= 3);
  await Bun.sleep(300);
  expect(await items()).toEqual([...ids].sort());
});

test("a phone that is gone is owed nothing", async () => {
  const { service, b } = await connected();
  const said = spyOn(console, "error").mockImplementation(() => {});
  stops.push(() => said.mockRestore());
  service.down(true);
  await b.ask("One?");
  await until(() => service.asked >= 2 && owed(b.hub) === 1);
  await b.call("DELETE", "/api/push/subscription", { endpoint: b.phones()[0] });
  await until(() => b.db.getSetting("push-owed") === "");
  const asked = service.asked;
  service.down(false);
  await Bun.sleep(200);
  expect(service.asked).toBe(asked);
});

test("a slow service holds up nothing else, and the web app on the same phone steps in", async () => {
  const { service, b } = await connected();
  const said = spyOn(console, "error").mockImplementation(() => {});
  stops.push(() => said.mockRestore());
  await b.browser("laptop", "100.64.0.2");
  await b.browser("phone");
  const { promise, resolve } = Promise.withResolvers<void>();
  service.slow(promise);
  const start = Date.now();
  await b.ask("One?");
  await until(() => b.inBrowser.length === 1);
  expect(Date.now() - start).toBeLessThan(1000);
  expect(b.inBrowser).toEqual(["/laptop"]);

  service.down(true);
  resolve();
  await until(() => b.inBrowser.length === 2);
  expect(b.inBrowser).toEqual(["/laptop", "/phone"]);
  // It has buzzed there, so the app doesn't do it again
  service.down(false);
  await Bun.sleep(150);
  expect(service.sent).toHaveLength(0);
});

/** The same in quiet hours, which end in five minutes. */
async function atNight(answer?: Parameters<typeof startRelay>[0]) {
  const c = await connected(answer);
  const said = spyOn(console, "error").mockImplementation(() => {});
  stops.push(() => said.mockRestore());
  const now = Date.now();
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString().slice(11, 16);
  const hours = (from: number, to: number) => c.b.hub.setQuietHours({ on: true, from: at(from), to: at(to), zone: "UTC" });
  /** Lets the time pass, as on a computer that is awake. */
  const go = (minutes: number) => {
    for (let ms = 0; ms < minutes * 60_000; ms += 30_000) {
      later(30_000);
      c.b.hub.tick();
    }
  };
  return { ...c, hours, go, loud: () => c.service.sent.filter((sent) => sent.payload.sealed && sent.payload.aps.alert) };
}

test("a night through the service: only what is blocked buzzes, and the rest comes once in the morning", async () => {
  const { service, b, hours, go, loud } = await atNight();
  hours(-60, 5);
  const first = await b.ask("One?");
  await until(() => service.sent.length === 1);
  await b.ask("Two?", { repo: "docs" });
  await until(() => service.sent.length === 2);
  expect(loud()).toEqual([]);
  // The number is right in the meantime
  expect(await read(service.sent[1]!)).toEqual({ count: 2, open: [expect.any(String), expect.any(String)] });

  await b.ask("The shop is down", { state: "blocked" });
  await until(() => loud().length === 1);
  const urgent = loud()[0]!;
  expect(await read(urgent)).toMatchObject({ title: "shop: claude is blocked", count: 3 });
  // Apple keeps it as long as any question
  expect(Number(urgent.headers["apns-expiration"]) - Date.now() / 1000).toBeLessThanOrEqual(4 * 3600);

  go(7);
  await until(() => loud().length === 2);
  const morning = loud()[1]!;
  expect(await read(morning)).toMatchObject({ title: expect.stringMatching(/^3 questions from /), item: `post:${first}`, count: 3, answers: null });
  expect(morning.headers["apns-collapse-id"]).toBe("quiet-hours");
  // One for a phone that is off until noon
  expect(Number(morning.headers["apns-expiration"]) - Date.now() / 1000).toBeGreaterThan(11 * 3600);
  go(20);
  await Bun.sleep(150);
  expect(loud()).toHaveLength(2);
});

test("a morning on which the service is down: the phone hears it once, and other devices don't hear it again", async () => {
  const { service, b, hours, go, loud } = await atNight();
  await b.browser("laptop", "100.64.0.2");
  hours(-60, 5);
  await b.ask("One?");
  await until(() => service.sent.length === 1);
  await b.ask("Two?");
  await until(() => service.sent.length === 2);
  service.down(true);
  const before = service.asked;
  go(7);
  await until(() => b.inBrowser.length === 1 && service.asked > before);
  service.down(false);
  // Only what counts the tries in the morning tries again, however long this takes
  await Bun.sleep(150);
  expect(loud()).toEqual([]);
  go(1);
  await until(() => loud().length === 1);
  go(20);
  await Bun.sleep(150);
  expect(loud()).toHaveLength(1);
  expect(b.inBrowser).toEqual(["/laptop"]);
});

test("a question the service couldn't take before the quiet hours waits for their end, unless it is urgent", async () => {
  const { service, b, hours, loud } = await atNight();
  service.down(true);
  const waits = await b.ask("One?");
  await b.ask("The shop is down", { state: "blocked" });
  await until(() => service.asked >= 2);
  hours(0, 60);
  service.down(false);
  await until(() => loud().length === 1);
  expect(await read(loud()[0]!)).toMatchObject({ title: "shop: claude is blocked" });
  await Bun.sleep(300);
  expect(loud()).toHaveLength(1);

  later(61 * 60_000);
  await until(() => loud().length === 2);
  expect(await read(loud()[1]!)).toMatchObject({ item: `post:${waits}`, count: 2 });
});

test("word of a new device goes to the phone through the service too, and nowhere while that is off", async () => {
  const { service, b, pass } = await connected();
  await b.hub.push!.tell({ title: "New device", body: "A browser counts as you now." });
  expect(await read(service.sent[0]!)).toEqual({ title: "New device", body: "A browser counts as you now." });
  // It takes no other notification's place
  expect(service.sent[0]!.headers).not.toHaveProperty("apns-collapse-id");

  const off = board({});
  off.db.savePushSubscription({ endpoint: `relay:${pass}`, ...phoneKeys, device: "iphone", topic: TOPIC });
  await off.hub.push!.tell({ title: "New device", body: "Another one." });
  await off.ask();
  await Bun.sleep(50);
  expect(off.db.listPushLogs()).toEqual([]);
  expect(service.asked).toBe(1);
});

test("a phone with the app from TestFlight is a device of yours, and hears what only those do", async () => {
  const service = await relay();
  const b = boards((fn) => stops.push(fn)).start({ push: { relay: service.address, tidyMs: 20 } });
  const pass = (await service.pass(TOKEN)).body.pass as string;
  service.sent.length = 0;
  // As the app sends it, without the marks of a browser
  const register = (as: Record<string, string>, endpoint: string) => b.call("POST", "/api/push/subscription", as, { endpoint, topic: TOPIC, keys: phoneKeys });
  expect((await register(b.phone, `relay:${pass}`)).status).toBe(201);
  const phone = (await b.get(b.phone)).you!;
  expect(phone).toMatchObject({ kind: "phone", name: "iphone" });
  const saved = () => b.db.db.query("SELECT endpoint, known FROM push_subscriptions ORDER BY rowid").all();
  expect(saved()).toEqual([{ endpoint: `relay:${pass}`, known: phone.id }]);

  // A laptop wants to count too. The question goes to the phone through the service, and its answer counts
  const laptop = await b.confirm(b.laptop);
  await until(() => service.sent.length === 1);
  expect(await read(service.sent[0]!)).toMatchObject({ title: "Is this you?", item: expect.stringMatching(/^confirm:/) });

  // What needs the phone comes the same way
  expect((await b.send("/api/always-yes", laptop, { repo: "shop", kind: "merge", on: true })).status).toBe(403);
  await until(() => service.sent.length === 2);
  expect(await read(service.sent[1]!)).toMatchObject({ title: "Allow this?" });

  // An answer from a notification counts as yours, and the same from a computer that isn't yours doesn't
  const answer = async (as: Record<string, string>) => {
    const { id } = (await (await b.call("POST", "/api/posts", {}, { agent: "claude", host: "mbp", repo: "shop", message: "Ship it?", choices: ["Yes", "No"], state: "needs-you" })).json()) as { id: string };
    await b.call("POST", `/api/posts/${id}/replies`, as, { message: "Yes", author: "you", source: "human", resolve: true });
    return b.db.getPost(id)!.replies.at(-1)!;
  };
  const other = from(b, "100.64.0.7");
  expect((await answer(b.phone)).unknownDevice).toBeUndefined();
  expect((await answer(other)).unknownDevice).toBe(true);

  // Nobody else's sign-ups take its place, however many there are
  for (let i = 0; i < 30; i++) await register(other, `relay:${"A".repeat(60)}${String(i).padStart(4, "0")}`);
  expect(saved()).toContainEqual({ endpoint: `relay:${pass}`, known: phone.id });
  // And with a new pass of its own it is there once
  const next = (await service.pass(TOKEN)).body.pass as string;
  expect(next).not.toBe(pass);
  expect((await register(b.phone, `relay:${next}`)).status).toBe(201);
  expect(saved().filter((s: any) => s.known)).toEqual([{ endpoint: `relay:${next}`, known: phone.id }]);
});
