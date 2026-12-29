import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { DEVICE_HEADER, DEVICE_KEY } from "../src/shared/devices";
import { changeSettings, writeNote } from "../src/web/api";
import { useConfirms } from "../src/web/confirms";
import { asMe, confirmBrowser, doneConfirming } from "../src/web/device";
import { useSignUp } from "../src/web/push";
import { runHook } from "./page";

const real = { fetch: globalThis.fetch, localStorage: globalThis.localStorage };
let kept: Map<string, string>;
let sent: Array<{ path: string; key: string | null; body: unknown }>;
/** The key that Board knows, once this browser is confirmed. */
let known: string | null;

beforeEach(() => {
  [kept, sent, known] = [new Map(), [], null];
  globalThis.localStorage = {
    getItem: (name: string) => kept.get(name) ?? null,
    setItem: (name: string, value: string) => void kept.set(name, value),
  } as Storage;
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const key = new Headers(init.headers).get(DEVICE_HEADER);
    sent.push({ path, key, body: init.body && JSON.parse(String(init.body)) });
    if (path === "/api/push") return Response.json({ publicKey: "AQID" });
    if (path === "/given") return Response.json({}, { headers: { [DEVICE_HEADER]: "device_new" } });
    return known !== null && key === known ? Response.json({ ok: true }) : Response.json({ error: "Confirm it first.", missing: "device" }, { status: 403 });
  }) as typeof fetch;
});
afterEach(() => {
  doneConfirming(false);
  Object.assign(globalThis, real);
});

const settled = () => new Promise((done) => setTimeout(done, 5));

test("the page keeps what Board knows this browser by, and sends it with everything it changes", async () => {
  await asMe("/given");
  expect(kept.get(DEVICE_KEY)).toBe("device_new");
  known = "device_new";
  await changeSettings({ agentsWake: true });
  await writeNote({ host: "studio", repo: null, to: null, state: "note", message: "Hi" });
  expect(sent.slice(1).map((s) => s.key)).toEqual(["device_new", "device_new"]);
  expect(sent.at(-1)!.body).toMatchObject({ agent: "you", source: "human", message: "Hi" });
});

test("a change waits while the browser is confirmed, and then goes out once", async () => {
  let done = false;
  const change = changeSettings({ agentsWake: false }).then(() => (done = true));
  await settled();
  expect([sent.length, done]).toEqual([1, false]);
  known = "device_now";
  kept.set(DEVICE_KEY, "device_now");
  doneConfirming(true);
  await change;
  expect(sent.map((s) => s.body)).toEqual([{ agentsWake: false }, { agentsWake: false }]);
});

test("one that you don't confirm says why it didn't go, and doesn't ask twice", async () => {
  const change = changeSettings({ agentsWake: false }).then(() => "sent", (err: Error) => err.message);
  await settled();
  doneConfirming(false);
  expect(await change).toBe("Confirm it first.");
  // Confirmed, and Board still doesn't know it
  const again = changeSettings({ agentsWake: false }).then(() => "sent", (err: Error) => err.message);
  await settled();
  doneConfirming(true);
  expect(await again).toBe("Confirm it first.");
  expect(sent).toHaveLength(3);
});

test("the page asks Board once as it opens, which is what makes a phone count, and only once it has Board's own answer", async () => {
  let [live, stamp] = [false, undefined as string | undefined];
  const page = await runHook(() => useConfirms({ stamp, live, onFirst: () => {} }));
  expect(sent).toEqual([]);
  live = true;
  await page.again();
  await page.again();
  expect(sent.map((s) => s.path)).toEqual(["/api/devices"]);
  // Something waits, so it asks for that
  stamp = "1";
  await page.again();
  expect(sent.map((s) => s.path)).toEqual(["/api/devices", "/api/devices"]);
  await page.end();
});

test("alerts are signed up for with what Board knows the browser by, and again once it is confirmed", async () => {
  kept.set(DEVICE_KEY, "device_old");
  known = "device_now";
  const sub = {
    options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
    toJSON: () => ({ endpoint: "https://push.example.com/1", keys: { p256dh: "p", auth: "a" } }),
  };
  const worker = { pushManager: { getSubscription: async () => sub } };
  const before = { Notification: globalThis.Notification, PushManager: globalThis.PushManager };
  Object.assign(globalThis, { Notification: { permission: "granted" }, PushManager: class {} });
  Object.assign(navigator, { serviceWorker: { register: async () => worker, ready: Promise.resolve(worker) } });
  const signUps = () => sent.filter((s) => s.path === "/api/push/subscription");
  let on = 0;
  const page = await runHook(() => useSignUp(true, () => on++));
  await settled();
  expect([signUps().map((s) => s.key), signUps()[0]!.body, on]).toEqual([["device_old"], { ...sub.toJSON(), showQuestion: true }, 0]);
  // Turned down, or not now: nothing has changed
  await act(async () => void (confirmBrowser(), doneConfirming(false)));
  await page.again();
  await settled();
  expect(signUps()).toHaveLength(1);
  kept.set(DEVICE_KEY, "device_now");
  await act(async () => void (confirmBrowser(), doneConfirming(true)));
  await settled();
  expect([signUps().map((s) => s.key), on]).toEqual([["device_old", "device_now"], 1]);
  await page.end();
  Object.assign(globalThis, before);
  Reflect.deleteProperty(navigator, "serviceWorker");
});
