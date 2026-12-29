/** Which of the human's devices this is. Board knows a phone by itself, and a browser once another device confirmed it. */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { DEVICE_HEADER, DEVICE_KEY, type DevicesState, type Missing } from "../shared/devices";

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

/** Whether Board turned something down only because it doesn't know this browser yet. */
export async function lacksDevice(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  const body = (await res.clone().json().catch(() => null)) as { missing?: Missing } | null;
  return body?.missing === "device";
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

/** Has the human confirm this browser. Says whether they did, once that is over. */
export const confirmBrowser = (): Promise<boolean> =>
  new Promise((done) => {
    waiting.push(done);
    tell();
  });

/** The human confirmed it, or doesn't want to now. */
export function doneConfirming(ok: boolean): void {
  const all = waiting;
  waiting = [];
  if (ok) confirmed++;
  for (const done of all) done(ok);
  tell();
}

export const useConfirming = (): boolean => useSyncExternalStore(listen, () => waiting.length > 0);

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
