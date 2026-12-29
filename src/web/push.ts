/** Alerts that arrive while Board is closed. */
import { useEffect } from "react";
import { asMe, useConfirmed } from "./device";
import { askApp, inApp } from "./native";
import { parseErrorResponse } from "./utils";

async function send(method: string, path: string, body: unknown): Promise<void> {
  const res = await asMe(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await parseErrorResponse(res, "Could not reach Board"));
}

export function pushSupported(): boolean {
  return inApp() || ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window);
}

/** Safari on iPhone and iPad only has notifications in an app on the Home Screen. */
export function needsInstall(): boolean {
  const ios =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return ios && !inApp() && !matchMedia("(display-mode: standalone)").matches;
}

function bytes(base64url: string): Uint8Array<ArrayBuffer> {
  const raw = atob(base64url.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

async function subscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

const SHOW_QUESTION = "bodo:alert-question";

/** Whether alerts on this device say what is asked, not only where. */
export function showsQuestion(): boolean {
  try {
    return localStorage.getItem(SHOW_QUESTION) !== "0";
  } catch {
    return true;
  }
}

export function setShowsQuestion(on: boolean): void {
  try {
    localStorage.setItem(SHOW_QUESTION, on ? "1" : "0");
  } catch {}
}

export interface AppAlerts {
  on: boolean;
  /** The service they go through on their way to Apple. Left out when Board sends them itself, and by an older app. */
  through?: string;
  /** Nobody has been asked yet. An older app asks by itself, the first time it is opened. */
  asks?: boolean;
}

/** How they get to the iPhone app, for whoever wonders what passes there. */
export const alertsWay = (through: string | null): string =>
  `On their way here, notifications pass through ${through ? `${through.replace(/^push\.(?=board\.systems$)/, "")} and ` : ""}Apple. They are scrambled, and only this iPhone can read them.`;

/** Whether the iPhone app has alerts on. */
export function appAlerts(): Promise<AppAlerts> {
  return askApp<AppAlerts>("alerts", { showQuestion: showsQuestion() });
}

/** Subscribes this device, or confirms that it still is. */
export async function enablePush(): Promise<void> {
  if (inApp()) return askApp("alerts", { on: true, showQuestion: showsQuestion() });
  await navigator.serviceWorker.register("/sw.js");
  const { pushManager } = await navigator.serviceWorker.ready;
  const res = await fetch("/api/push", { cache: "no-store" });
  if (!res.ok) throw new Error("Could not reach Board");
  const key = bytes(((await res.json()) as { publicKey: string }).publicKey);

  let sub = await pushManager.getSubscription();
  // It belongs to a board that has since been reset
  if (sub && !sameKey(sub.options.applicationServerKey, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const { endpoint, keys } = sub.toJSON();
  await send("POST", "/api/push/subscription", { endpoint, keys, showQuestion: showsQuestion() });
}

/**
 * Signs a browser with alerts on up again as the page opens, which covers those turned on before they worked while
 * Board is closed, and a sign-up that ran out. Also once it was confirmed, so that Board knows whose it is.
 */
export function useSignUp(on: boolean, onDone: () => void): void {
  const confirmed = useConfirmed();
  useEffect(() => {
    if (!on || !pushSupported() || inApp() || Notification.permission !== "granted") return;
    enablePush().then(onDone, () => {});
    // Turning them on signs up by itself
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmed]);
}

export async function disablePush(): Promise<void> {
  if (inApp()) return askApp("alerts", { on: false });
  const sub = await subscription();
  if (!sub) return;
  await sub.unsubscribe();
  await send("DELETE", "/api/push/subscription", { endpoint: sub.endpoint });
}

export async function testPush(): Promise<void> {
  if (inApp()) return askApp("alerts-test");
  const sub = await subscription();
  if (!sub) throw new Error("This device isn't subscribed. Turn notifications off and on again.");
  await send("POST", "/api/push/test", { endpoint: sub.endpoint });
}
