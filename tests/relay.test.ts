import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { makePass, readPass } from "../relay/src/pass";
import { networks } from "../src/shared/networks";
import { type SentToApple, startRelay, TOKEN, TOPIC, words, worker } from "./relay-service";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const OTHER = "b2".repeat(32);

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

const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));

test("nobody can send words of their own", async () => {
  const service = await relay();
  const { pass } = (await service.pass(TOKEN)).body;
  const good = await words();
  const plain = (text: string) => Buffer.from(text).toString("base64");
  for (const body of [
    {},
    { sealed: "Your account is locked. Call us." },
    { sealed: plain("Your account is locked. Call us at once, or go to example.com and type your password there. ".repeat(2)) },
    { sealed: good.slice(0, 40) },
    { sealed: good, quiet: "no" },
    { sealed: good, long: 720 },
    { sealed: good, name: "Your account is locked" },
    { sealed: good, name: "x".repeat(65) },
    { sealed: `${good}"` },
  ]) {
    expect((await service.send(pass, body)).body).toEqual({ reason: "BadMessage", from: "relay" });
  }
  expect((await service.send(pass, { sealed: await words("x".repeat(4000)) })).status).toBe(413);
  expect((await service.send(pass, { sealed: "A".repeat(20_000) })).status).toBe(400);
  expect(service.sent).toHaveLength(1);

  // What it doesn't know about it leaves out
  const extra = { aps: { alert: "Your account is locked." }, title: "x", topic: "com.example.other", token: OTHER };
  expect((await service.send(pass, { sealed: good, ...extra })).status).toBe(200);
  expect(service.sent[1]).toMatchObject({ path: `/3/device/${TOKEN}`, headers: { "apns-topic": TOPIC } });
  expect(service.sent[1]!.payload).toEqual({ aps: expect.objectContaining({ alert: { title: "Board", body: "Has a question for you." } }), sealed: good });
});

test("Apple keeps what came in during quiet hours for longer than one question, and never longer than that", async () => {
  const service = await relay();
  const { pass } = (await service.pass(TOKEN)).body;
  const sealed = await words();
  await service.send(pass, { sealed });
  await service.send(pass, { sealed, long: true, name: "quiet-hours", ttl: 1e9 });
  const hours = service.sent.slice(1).map(({ headers }) => (Number(headers["apns-expiration"]) * 1000 - Date.now()) / 3_600_000);
  expect(hours.map(Math.round)).toEqual([4, 12]);
});

test("only a phone that Apple knows gets a pass, for this app alone", async () => {
  const service = await relay(({ path }) => (path.endsWith(TOKEN) ? [200] : [400, "BadDeviceToken"]));
  const got = await service.pass(TOKEN);
  expect(got.status).toBe(201);
  // It only asks. Nothing shows, and it isn't kept for later
  expect(service.sent).toEqual([
    { path: `/3/device/${TOKEN}`, headers: expect.objectContaining({ "apns-push-type": "background", "apns-expiration": "0" }), payload: { aps: { "content-available": 1 } } },
  ]);
  expect((await service.pass(OTHER)).body).toEqual({ reason: "BadDeviceToken", from: "apple" });
  expect((await service.pass(TOKEN, { topic: "com.somebody.board" })).body.reason).toBe("NotThisApp");
  for (const token of ["", "xyz", "a1".repeat(31), `${TOKEN}/../x`, `${TOKEN}\n`, TOKEN.toUpperCase(), 7]) {
    expect((await service.pass(token as string)).body.reason).toBe("BadPhone");
  }
  expect(service.sent).toHaveLength(2);
  // Nothing is kept about any of them
  expect(service.phones.size).toBe(0);
});

test("a pass that wasn't made here, or long ago, is turned down for good", async () => {
  const service = await relay();
  const { pass } = (await service.pass(TOKEN)).body;
  const good = { sealed: await words() };
  const last = pass.at(-2) === "A" ? "B" : "A";
  const elsewhere = await makePass(Buffer.alloc(32, 1).toString("base64"), { phone: TOKEN, at: Date.now() });
  for (const wrong of ["", TOKEN, "a".repeat(87), pass.slice(0, -4), pass.slice(0, -2) + last + pass.at(-1), elsewhere]) {
    expect((await service.send(wrong, good)).body).toEqual({ reason: "UnknownPass", from: "relay" });
  }
  expect((await service.call("POST", "/v1/send", good)).status).toBe(410);
  expect((await service.send(pass, good)).status).toBe(200);
  later(181 * DAY);
  expect((await service.send(pass, good)).body).toEqual({ reason: "PassRanOut", from: "relay" });
  // The secret is what makes them
  expect(await readPass(service.env.PASS_KEY, pass)).toMatchObject({ phone: TOKEN });
  expect(readPass("c2hvcnQ=", pass)).rejects.toThrow("too short");
});

test("the app keeps its pass for a month, and gets another one after that", async () => {
  const service = await relay();
  const { pass } = (await service.pass(TOKEN)).body;
  expect((await service.pass(TOKEN, { pass })).body).toEqual({ pass });
  // Without troubling Apple
  expect(service.sent).toHaveLength(1);
  // Not somebody else's
  expect((await service.pass(OTHER, { pass })).body.pass).not.toBe(pass);
  later(31 * DAY);
  const next = (await service.pass(TOKEN, { pass })).body.pass;
  expect(next).not.toBe(pass);
  // The board may not have the new one yet
  for (const either of [pass, next]) expect((await service.send(either, { sealed: await words() })).status).toBe(200);
});

test("a phone takes its pass back, and only the phone can", async () => {
  const service = await relay();
  const old = (await service.pass(TOKEN)).body.pass;
  const good = { sealed: await words() };
  const withdraw = (token: unknown, pass: unknown) => service.call("DELETE", "/v1/pass", { token, pass });

  // Whoever found the pass has no use for this
  expect((await withdraw(OTHER, old)).status).toBe(403);
  expect((await withdraw(undefined, old)).status).toBe(403);
  expect((await service.send(old, good)).status).toBe(200);

  // It moves to another board, and word of the old one comes in late
  await Bun.sleep(2);
  const next = (await service.pass(TOKEN)).body.pass;
  expect((await withdraw(TOKEN, old)).status).toBe(200);
  expect((await service.send(old, good)).body).toEqual({ reason: "PassWithdrawn", from: "relay" });
  expect((await service.send(next, good)).status).toBe(200);
  // It doesn't come back
  expect((await service.pass(TOKEN, { pass: old })).body.pass).not.toBe(old);
  await withdraw(TOKEN, "nonsense");
  expect((await service.send(next, good)).status).toBe(200);

  // What is kept about it is a time, and that goes too
  const [kept] = [...service.phones.values()];
  expect([...kept!.values.keys()].sort()).toEqual(["allowance", "withdrawn"]);
  later(9 * HOUR);
  await service.wake();
  expect([...kept!.values.keys()]).toEqual(["withdrawn"]);
  later(181 * DAY);
  await service.wake();
  expect(kept!.values.size).toBe(0);
  expect(kept!.alarm).toBeNull();
});

test("a busy board never meets the limits, and somebody with a stolen pass does", async () => {
  const service = await relay();
  setSystemTime(new Date("2027-01-04T08:00:00Z"));
  const { pass } = (await service.pass(TOKEN)).body;
  const good = { sealed: await words() };
  const statuses = new Set<number>();
  // A bad morning with 60 questions in ten minutes, each closed again, and 100 in the whole day
  for (let i = 0; i < 100; i++) {
    for (const quiet of [false, true]) statuses.add((await service.send(pass, { ...good, quiet })).status);
    later(i < 60 ? 10_000 : 9 * 60_000);
  }
  expect([...statuses]).toEqual([200]);

  later(8 * HOUR);
  await service.wake();
  // Nothing is left of all that
  expect([...service.phones.values()].map((kept) => kept.values.size)).toEqual([0]);

  for (let i = 0; i < 200; i++) expect((await service.send(pass, good)).status).toBe(200);
  const refused = await service.send(pass, good);
  expect(refused.body).toEqual({ reason: "TooManyForThisPhone", from: "relay" });
  expect(refused.headers.get("retry-after")).toBe("300");
  later(HOUR);
  let more = 0;
  while ((await service.send(pass, good)).status === 200) more++;
  expect(more).toBe(25);
  // Others have their own
  expect((await service.send((await service.pass(OTHER)).body.pass, good)).status).toBe(200);
});

test("one network can't keep others out", async () => {
  const service = await relay();
  const from = (ip: string) => ({ "cf-connecting-ip": ip });
  const ask = (ip: string, token = TOKEN) => service.call("POST", "/v1/pass", { token, topic: TOPIC }, from(ip));
  for (let i = 0; i < 10; i++) expect((await ask("203.0.113.7")).status).toBe(201);
  expect((await ask("203.0.113.7")).body.reason).toBe("TooManyNewPhones");
  expect((await ask("203.0.113.8")).status).toBe(201);
  // One home has more of these than anybody could count
  for (let i = 0; i < 10; i++) await ask(`2001:db8:1:2::${i}`);
  expect((await ask("2001:db8:1:2:ffff:1:2:3")).status).toBe(429);
  expect((await ask("2001:db8:1:3::1")).status).toBe(201);

  service.limits.ALL_NEW_PHONES.most = 0;
  expect((await ask("203.0.115.1")).status).toBe(429);
  // That stops new phones, not the notifications of the others
  const pass = await makePass(service.env.PASS_KEY, { phone: TOKEN, at: Date.now() });
  expect((await service.send(pass, { sealed: await words() })).status).toBe(200);
  service.limits.SENDERS.most = 0;
  expect((await service.send(pass, { sealed: await words() })).body.reason).toBe("TooManyFromHere");
});

test("one server, or a whole provider, can't use up what is there for everybody", async () => {
  const service = await relay();
  const ask = (ip: string) => service.call("POST", "/v1/pass", { token: TOKEN, topic: TOPIC }, { "cf-connecting-ip": ip });
  const got = async (ips: string[]) => {
    let passes = 0;
    for (const ip of ips) if ((await ask(ip)).status === 201) passes++;
    return passes;
  };
  const many = (of: (n: string) => string) => Array.from({ length: 700 }, (_, n) => of(n.toString(16)));
  // What one server at an ordinary host has: 65,536 homes' worth
  expect(await got(many((n) => `2001:db8:1:${n}::1`))).toBe(20);
  // And a provider that gives somebody many of those
  expect(await got(many((n) => `2001:db8:${n}:1::1`))).toBe(20);
  expect(await got(many((n) => `198.51.${parseInt(n, 16) % 250}.${parseInt(n, 16) % 249}`))).toBe(40);
  // A phone somewhere else gets its pass as ever
  expect((await ask("2a00:1234:5678:1::1")).status).toBe(201);
  expect((await ask("192.0.2.1")).status).toBe(201);
});

test("one pass can't keep the service busy", async () => {
  const service = await relay();
  const { pass } = (await service.pass(TOKEN)).body;
  const sealed = await words();
  service.limits.ONE_PHONE.most = 3;
  for (let i = 0; i < 3; i++) expect((await service.send(pass, { sealed })).status).toBe(200);
  expect((await service.send(pass, { sealed })).body).toEqual({ reason: "TooManyForThisPhone", from: "relay" });
  expect((await service.pass(TOKEN, { pass })).status).toBe(429);
  expect((await service.call("DELETE", "/v1/pass", { token: TOKEN, pass })).status).toBe(429);
  expect(service.sent).toHaveLength(4);
});

test("which addresses count as one home, one block and one provider", () => {
  expect(networks("203.0.113.7")).toEqual(["203.0.113.7", "203.0.113", "203.0"]);
  expect(networks("2001:db8:1:2:3:4:5:6")).toEqual(["2001:db8:1:2", "2001:db8:1", "2001:db8"]);
  expect(networks("2001:db8::1")).toEqual(["2001:db8:0:0", "2001:db8:0", "2001:db8"]);
  expect(networks("::1")).toEqual(["0:0:0:0", "0:0:0", "0:0"]);
  expect(networks("2001:db8:1:2::")).toEqual(["2001:db8:1:2", "2001:db8:1", "2001:db8"]);
});

test("without being told where Apple is, nothing is sent anywhere", async () => {
  const service = await relay();
  const { pass } = (await service.pass(TOKEN)).body;
  service.env.APNS_SERVER = "";
  const out = spyOn(globalThis, "fetch");
  stops.push(() => out.mockRestore());
  const errors = spyOn(console, "error").mockImplementation(() => {});
  stops.push(() => errors.mockRestore());
  expect((await service.pass(OTHER)).body.reason).toBe("NotWorking");
  expect((await service.send(pass, { sealed: await words() })).body.reason).toBe("NotWorking");
  expect(out).not.toHaveBeenCalled();
});

test("everything is sent under one signature, which changes every 45 minutes", async () => {
  const service = await relay();
  // Later than anything another test signed
  later(400 * DAY);
  const { pass } = (await service.pass(TOKEN)).body;
  const good = { sealed: await words() };
  const signatures = () => new Set(service.sent.map(({ headers }) => headers.authorization)).size;
  await Promise.all(Array.from({ length: 5 }, () => service.send(pass, good)));
  // Also in all the other places it runs in, which ask the same one
  const signer = () => service.env.SIGNER.getByName("apple").signature();
  const [one, two] = await Promise.all([signer(), signer()]);
  expect(two.text).toBe(one.text);
  expect(service.sent.at(-1)!.headers.authorization).toBe(`bearer ${one.text}`);
  expect(signatures()).toBe(1);
  later(44 * 60_000);
  await service.send(pass, good);
  expect(signatures()).toBe(1);
  later(2 * 60_000);
  await service.send(pass, good);
  expect(signatures()).toBe(2);
  expect([...service.signer.keys()]).toEqual(["apple"]);

  // With another key it doesn't go on with what the old one signed
  const before = await signer();
  service.env.APNS_KEY_ID = "NEW123DEFG";
  expect((await signer()).text).not.toBe(before.text);
});

test("what Apple says reaches the board, and trouble with our key is not the phone's fault", async () => {
  let answer: [number, string?] = [200];
  const service = await relay(() => answer);
  const { pass } = (await service.pass(TOKEN)).body;
  for (const [apple, status] of [
    [[410, "Unregistered"], 410],
    [[410, "ExpiredToken"], 410],
    [[400, "BadDeviceToken"], 410],
    [[400, "DeviceTokenNotForTopic"], 410],
    [[429, "TooManyRequests"], 429],
    [[413, "PayloadTooLarge"], 413],
    [[400, "BadCollapseId"], 400],
    [[403, "InvalidProviderToken"], 502],
    [[403, "BadEnvironmentKeyIdInToken"], 502],
    [[400, "TopicDisallowed"], 502],
    [[429, "TooManyProviderTokenUpdates"], 502],
    [[500, "InternalServerError"], 503],
    [[503, "ServiceUnavailable"], 503],
  ] as Array<[[number, string], number]>) {
    answer = apple;
    expect(await service.send(pass, { sealed: await words() })).toMatchObject({ status, body: { reason: apple[1], from: "apple" } });
  }
  service.env.APNS_SERVER = "http://127.0.0.1:1";
  expect(await service.send(pass, { sealed: await words() })).toMatchObject({ status: 504, body: { reason: "NoAnswer" } });
});

test("what is kept and written down names nobody", async () => {
  const lines: unknown[] = [];
  const spies = (["log", "error", "warn", "info"] as const).map((how) => spyOn(console, how).mockImplementation((...said) => void lines.push(said)));
  stops.push(() => spies.forEach((spy) => spy.mockRestore()));
  const service = await relay();
  const ip = { "cf-connecting-ip": "203.0.113.7" };
  const { pass } = (await service.call("POST", "/v1/pass", { token: TOKEN, topic: TOPIC }, ip)).body;
  const good = await words();
  await service.call("POST", "/v1/send", { sealed: good, name: "a-name" }, { ...ip, authorization: `Bearer ${pass}` });
  await service.call("DELETE", "/v1/pass", { token: TOKEN, pass }, ip);
  expect(lines).toEqual([]);

  // When something breaks it says what kind of thing, and no more
  service.env.PHONES = { getByName: () => { throw new TypeError(`${TOKEN} ${pass}`); } };
  expect((await service.call("POST", "/v1/send", { sealed: good }, { authorization: `Bearer ${pass}` })).body.reason).toBe("NotWorking");
  expect(lines).toEqual([["TypeError"]]);

  const kept = JSON.stringify([...service.phones, ...service.signer].map(([name, { values }]) => [name, ...values]));
  for (const secret of [TOKEN, pass, good, "203.0.113.7", "a-name"]) expect(kept).not.toContain(secret);
  expect([...service.phones.values()].flatMap(({ values }) => [...values.keys()]).sort()).toEqual(["allowance", "withdrawn"]);

  // And Cloudflare is told not to either, which it does unless asked not to
  const config = readFileSync(path.join(import.meta.dir, "../relay/wrangler.jsonc"), "utf8");
  const { observability, logpush } = Bun.JSONC.parse(config) as { observability: Record<string, unknown>; logpush: boolean };
  expect(observability).toEqual({ enabled: false, logs: { enabled: false }, traces: { enabled: false }, issues: { enabled: false } });
  expect(logpush).toBe(false);
});

test("it has nothing for anybody else", async () => {
  const service = await relay();
  for (const [method, where] of [["GET", "/v1/send"], ["GET", "/v1/pass"], ["PUT", "/v1/pass"], ["POST", "/"], ["GET", "/x"]] as const) {
    const { status, headers } = await service.call(method, where);
    expect(status).toBe(404);
    // So no website can use it from somebody's browser
    expect(headers.get("access-control-allow-origin")).toBeNull();
  }
  const page = await fetch(`${service.address}/`);
  expect(await page.text()).toContain("github.com/brijr/board/tree/main/relay");
  expect((await worker.fetch(new Request("http://push.example.com/v1/send", { method: "POST" }), service.env)).status).toBe(403);
});

