import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { act } from "react";
import { DEVICE_HEADER, DEVICE_KEY } from "../src/shared/devices";
import type { LinkPreview } from "../src/shared/previews";
import { type Post, STREAM_LIMIT } from "../src/shared/types";
import { changeSettings, sendAnswer, setAlwaysYes, writeNote } from "../src/web/api";
import { useConfirms } from "../src/web/confirms";
import { asMe, confirmBrowser, doneConfirming, useConfirming, useOnPhone } from "../src/web/device";
import { useOlderPosts } from "../src/web/feed";
import { allNotices, dropNotice } from "../src/web/notices";
import { useHeldPreviews } from "../src/web/previews";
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
  for (const { id } of allNotices()) dropNotice(id);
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
  expect(await change).toBe("Confirm this browser first.");
  // Confirmed, and Board still doesn't know it
  const again = changeSettings({ agentsWake: false }).then(() => "sent", (err: Error) => err.message);
  await settled();
  doneConfirming(true);
  expect(await again).toBe("Confirm it first.");
  expect(sent).toHaveLength(3);
});

/** What the header offers, and whether a dialog is open. */
async function watched() {
  let dialog = false;
  const page = await runHook(() => {
    const confirming = useConfirming();
    dialog = useOnPhone() !== null || confirming;
  });
  const header = () => allNotices().map((n) => n.text);
  const tap = () => act(async () => allNotices()[0]!.action!.run());
  return { page, header, tap, dialog: () => dialog };
}
const TO = { kind: "post", postId: "p", resolve: true } as Parameters<typeof sendAnswer>[0];

test("an answer that goes out after a while asks in the header, and nothing opens over the next question", async () => {
  const { page, header, tap, dialog } = await watched();
  const send = () => sendAnswer(TO, "Yes", undefined, { late: true }).then(() => "sent", (err: Error) => err.message);
  let [one, two] = [send(), send()];
  await act(settled);
  expect([header(), dialog()]).toEqual([["Not sent yet"], false]);
  await tap();
  expect([header(), dialog()]).toEqual([[], true]);
  // Not now, and both say so
  await act(async () => doneConfirming(false));
  expect([await one, await two, dialog()]).toEqual(["Confirm this browser first.", "Confirm this browser first.", false]);
  // Confirmed in some other way, so there is nothing left to offer
  [one, two] = [send(), send()];
  await act(settled);
  known = "device_now";
  kept.set(DEVICE_KEY, "device_now");
  await act(async () => (void confirmBrowser(), doneConfirming(true)));
  expect([await one, await two, header(), dialog()]).toEqual(["sent", "sent", [], false]);
  // Nobody taps it
  known = null;
  jest.useFakeTimers();
  one = send();
  await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
  expect(header()).toEqual(["Not sent yet"]);
  jest.advanceTimersByTime(60_001);
  jest.useRealTimers();
  expect([await one, header()]).toEqual(["Confirm this browser first.", []]);
  await page.end();
});

test("what the phone has to allow is said in the header too, when it goes out after a while", async () => {
  const { page, header, tap, dialog } = await watched();
  let said = "open";
  const ask = { id: "a", what: "Always yes to merges in shop", from: "Safari on laptop", on: "iphone", until: new Date(Date.now() + 60_000).toISOString() };
  globalThis.fetch = (async () => (said === "yes" ? Response.json({}) : Response.json({ error: "Allow this on iphone.", missing: "phone", ask }, { status: 403 }))) as unknown as typeof fetch;
  const change = (on: boolean) => setAlwaysYes("shop", "merge", on).then(() => "done", (err: Error) => err.message);
  // From a question, along with the answer to it
  let on = change(true);
  await act(settled);
  expect([header(), dialog()]).toEqual([["Allow on your phone"], false]);
  await tap();
  expect([header(), dialog()]).toEqual([[], true]);
  said = "yes";
  await act(async () => void (await on));
  expect([await on, header(), dialog()]).toEqual(["done", [], false]);
  // The same while it is only in the header
  said = "open";
  on = change(true);
  await act(settled);
  said = "yes";
  await act(async () => void (await on));
  expect([await on, header(), dialog()]).toEqual(["done", [], false]);
  // In Settings you wait for it, so it says so at once
  said = "open";
  const off = change(false);
  await act(settled);
  expect([header(), dialog()]).toEqual([[], true]);
  said = "yes";
  await act(async () => void (await off));
  await page.end();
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

const TITLE: LinkPreview = { postId: "p", title: "Buy them out", state: "open", own: true, image: null };
const PULL = "https://github.com/acme/secret/pull/7";

test("what the live board holds back is asked for with this browser's key, and says when that isn't known", async () => {
  const { fetch: board } = globalThis;
  let away = false;
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const res = await board(path, init);
    if (away) throw new TypeError("Load failed");
    return res.ok ? Response.json({ previews: { [PULL]: TITLE } }) : res;
  }) as typeof fetch;
  kept.set(DEVICE_KEY, "device_old");
  let held: string | undefined;
  let got = {};
  const page = await runHook(() => (got = useHeldPreviews(held)));
  await settled();
  expect([sent, got]).toEqual([[], { mine: {}, missing: false }]);
  held = "1";
  await page.again();
  await act(settled);
  expect([sent.map((s) => [s.path, s.key]), got]).toEqual([[["/api/previews", "device_old"]], { mine: {}, missing: true }]);
  // Confirmed, and nothing else had to change
  known = "device_now";
  kept.set(DEVICE_KEY, "device_now");
  await act(async () => void (confirmBrowser(), doneConfirming(true)));
  await act(settled);
  expect(got).toEqual({ mine: { [PULL]: TITLE }, missing: false });
  // The same isn't asked twice
  await page.again();
  await act(settled);
  expect(sent).toHaveLength(2);
  // Board away for a moment is no reason to say anything, or to stop trying
  away = true;
  held = "2";
  jest.useFakeTimers();
  await page.again();
  await act(async () => void (await Promise.resolve()));
  away = false;
  await act(async () => void jest.advanceTimersByTime(5001));
  jest.useRealTimers();
  await act(settled);
  expect([sent.length, got]).toEqual([4, { mine: { [PULL]: TITLE }, missing: false }]);
  // Nothing is held back any more, for example since the human turned that off
  known = null;
  held = "3";
  await page.again();
  await act(settled);
  expect(got).toEqual({ mine: {}, missing: true });
  held = undefined;
  await page.again();
  expect(got).toEqual({ mine: {}, missing: false });
  await page.end();
});

test("older posts are asked for the same way, and again once this browser is confirmed", async () => {
  const older = { id: "p", createdAt: "2026-01-01T00:00:00.000Z", message: "Cards are live" } as Post;
  globalThis.fetch = (async (_: string, init: RequestInit) => {
    const isKnown = new Headers(init.headers).get(DEVICE_HEADER) === known;
    return Response.json({ posts: [older], next: null, ...(isKnown ? { previews: { [PULL]: TITLE } } : { previews: {}, held: "1" }) });
  }) as typeof fetch;
  known = "device_now";
  const stream = Array.from({ length: STREAM_LIMIT }, (_, i) => ({ id: `s${i}`, createdAt: `2026-02-01T00:00:${String(59 - (i % 60)).padStart(2, "0")}.000Z` }) as Post);
  let got!: ReturnType<typeof useOlderPosts>;
  const page = await runHook(() => (got = useOlderPosts("", null, null, stream, false)));
  await act(async () => got.load());
  await act(settled);
  expect([got.posts.map((p) => p.id), got.previews, got.held]).toEqual([["p"], {}, true]);
  kept.set(DEVICE_KEY, "device_now");
  await act(async () => void (confirmBrowser(), doneConfirming(true)));
  await act(settled);
  expect([got.posts.map((p) => p.id), got.previews, got.held]).toEqual([["p"], { [PULL]: TITLE }, false]);
  await page.end();
});
