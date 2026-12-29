/** Which of the human's devices this is. Board knows a phone by itself, and a browser once another device confirmed it. */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { ASK_HEADER, DEVICE_HEADER, DEVICE_KEY, type DevicesState, type Refusal } from "../shared/devices";
import { addNotice, dropNotice } from "./notices";

/** What Board knows this browser by, when that isn't in a cookie. Without storage it lasts as long as the page. */
let ownKey: string | null = null;

function readKey(): string | null {
  try {
    // Another tab can have been confirmed since
    return localStorage.getItem(DEVICE_KEY) ?? ownKey;
  } catch {
    return ownKey;
  }
}

function keepKey(key: string): void {
  ownKey = key;
  try {
    localStorage.setItem(DEVICE_KEY, key);
  } catch {}
}

/** Sends something the human does, along with which browser it is from, and keeps what Board gives it for that. */
export async function asMe(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const key = readKey();
  if (key) headers.set(DEVICE_HEADER, key);
  const res = await fetch(path, { ...init, headers });
  const given = res.headers.get(DEVICE_HEADER);
  if (given) keepKey(given);
  return res;
}

/** What to do first, when Board turned something down only because of that. */
export async function whatItLacks(res: Response): Promise<Refusal | null> {
  if (res.status !== 403) return null;
  const body = (await res.clone().json().catch(() => null)) as Refusal | null;
  return body?.missing ? body : null;
}

type PhoneAsk = NonNullable<Refusal["ask"]>;
/** What the human has to allow on their phone, while something waits for that here. */
let onPhone: { ask: PhoneAsk; stop: () => void; notice: number | null } | null = null;
const LOOK_AGAIN_MS = 1500;

/**
 * Waits until the phone said something, and gives back what Board then answers to the same request. Says so in a dialog,
 * or in the header for what goes out a while after the tap.
 */
export async function untilAllowed(ask: PhoneAsk, send: (headers: Record<string, string>) => Promise<Response>, isLate = false): Promise<Response> {
  let stopped = false;
  let wake = () => {};
  const waiting: NonNullable<typeof onPhone> = {
    ask,
    stop: () => {
      stopped = true;
      wake();
    },
    notice: null,
  };
  const unsay = () => {
    if (waiting.notice !== null) dropNotice(waiting.notice);
    waiting.notice = null;
  };
  onPhone?.stop();
  onPhone = waiting;
  const show = () => (unsay(), tell());
  // Short, since beside the project there is little room. The dialog says which phone.
  if (isLate) waiting.notice = addNotice({ kind: "browser", text: "Allow on your phone", action: { label: "Show", run: show } });
  tell();
  try {
    for (;;) {
      await new Promise<void>((done) => {
        wake = done;
        setTimeout(done, LOOK_AGAIN_MS);
      });
      if (stopped) break;
      // Without a connection it is only looked at again
      const res = await send({ [ASK_HEADER]: ask.id }).catch(() => null);
      if (res && (await whatItLacks(res))?.missing !== "phone") return res;
      if (Date.parse(ask.until) + 60_000 < Date.now()) break;
    }
  } finally {
    unsay();
    if (onPhone === waiting) onPhone = null;
    tell();
  }
  void asMe("/api/devices/cancel", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: ask.id }) }).catch(() => {});
  throw new Error("It wasn’t allowed.");
}

/** Everything that waits for this browser to be confirmed. */
let waiting: Array<(ok: boolean) => void> = [];
/** How often it was, since the page opened. */
let confirmed = 0;
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((listener) => listener());
const listen = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

const LATE_MS = 60_000;
/** What waits in the header, until the human goes on from there or confirmed this browser anyway. */
let late: { ok: Promise<boolean>; over: (ok: boolean | Promise<boolean>) => void } | null = null;

/**
 * Has the human confirm this browser. Says whether they did, once that is over. `isLate` is for what goes out a while
 * after the tap: the header asks first then, so that nothing covers the question they are at by now.
 */
export function confirmBrowser(isLate = false): Promise<boolean> {
  if (!isLate || waiting.length > 0) {
    return new Promise((done) => {
      waiting.push(done);
      tell();
    });
  }
  if (late) return late.ok;
  let done: (ok: boolean | Promise<boolean>) => void;
  const ok = new Promise<boolean>((resolve) => (done = resolve));
  const over = (what: boolean | Promise<boolean>) => {
    late = null;
    clearTimeout(timer);
    dropNotice(notice);
    done(what);
  };
  const notice = addNotice({ kind: "browser", text: "Not sent yet", action: { label: "Confirm", run: () => over(confirmBrowser()) } });
  const timer = setTimeout(() => over(false), LATE_MS);
  late = { ok, over };
  return ok;
}

/** The human confirmed it, or doesn't want to now. */
export function doneConfirming(ok: boolean): void {
  const all = waiting;
  waiting = [];
  if (ok) {
    confirmed++;
    late?.over(true);
  }
  for (const done of all) done(ok);
  tell();
}

const OFFER_MS = 30_000;
let offered = false;
/** After an answer that Board took, but couldn't tell was the human's. Said once, in the header, and gone by itself. */
export function offerToConfirm(): void {
  if (offered) return;
  offered = true;
  const over = () => (clearTimeout(timer), dropNotice(notice));
  const run = () => (over(), void confirmBrowser());
  const notice = addNotice({ kind: "browser", text: "Is this you?", action: { label: "Confirm", run } });
  const timer = setTimeout(over, OFFER_MS);
}

export const useConfirming = (): boolean => useSyncExternalStore(listen, () => waiting.length > 0);
/** What a dialog is open about, and not what only the header says. */
export const useOnPhone = () => useSyncExternalStore(listen, () => (onPhone?.notice === null ? onPhone : null));

/** Changes each time that this browser was confirmed. */
export const useConfirmed = (): number => useSyncExternalStore(listen, () => confirmed);

export async function readDevices(): Promise<DevicesState | null> {
  try {
    const res = await asMe("/api/devices", { cache: "no-store", signal: AbortSignal.timeout(8000) });
    return res.ok ? ((await res.json()) as DevicesState) : null;
  } catch {
    return null;
  }
}

/** The human's devices, or null while that isn't known. A scoped board doesn't say. Looks again when `stamp` changes. */
export function useDevices(stamp: unknown, wanted = true): { devices: DevicesState | null; refresh: () => Promise<void> } {
  const [devices, setDevices] = useState<DevicesState | null>(null);
  const refresh = useCallback(async () => {
    const next = await readDevices();
    // What is there stays when Board can't be reached
    if (next) setDevices(next);
  }, []);
  useEffect(() => {
    if (wanted) void refresh();
    else setDevices(null);
  }, [refresh, stamp, wanted]);
  return { devices, refresh };
}
