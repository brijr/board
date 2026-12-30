/** The iPhone app, for whoever looks at Board without it. What the page and the app tell each other is in native.ts. */
import { useEffect, useState } from "react";
import type { AccessState } from "../shared/access";
import { inApp } from "./native";

/** Where anybody can get it. components/IphoneApp.tsx has it as a code for the camera too. */
export const GET_APP = "https://testflight.apple.com/join/kXfx8x8v";

/** Not for an iPad, which says that it is a Mac and has no app. */
export const isIPhone = (): boolean => /iPhone/.test(navigator.userAgent);

export interface AppOffer {
  /** This is the iPhone it would be on. */
  onPhone: boolean;
  /** The copy from TestFlight gets this board's notifications. Without that it is one you built with a key of your own. */
  fromTestFlight: boolean;
}

/** Whether there is an app for this device, or for a phone beside it, that works with this board. */
export async function findOffer(): Promise<AppOffer | null> {
  if (inApp() || /Android/.test(navigator.userAgent)) return null;
  const ask = async <T>(path: string): Promise<Partial<T>> => {
    const res = await fetch(path, { cache: "no-store" }).catch(() => null);
    return res?.ok ? ((await res.json()) as T) : {};
  };
  const [{ app, relay }, { you }] = await Promise.all([ask<{ app: boolean; relay: string }>("/api/push"), ask<AccessState>("/api/access")]);
  const [onPhone, fromTestFlight] = [isIPhone(), Boolean(relay)];
  // It can't sign in where a key is needed
  return !you && (fromTestFlight || (app && onPhone)) ? { onPhone, fromTestFlight } : null;
}

export function useAppOffer(): AppOffer | null {
  const [offer, setOffer] = useState<AppOffer | null>(null);
  useEffect(() => void findOffer().then(setOffer, () => {}), []);
  return offer;
}
