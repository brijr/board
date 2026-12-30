/** Who may use the board from other networks, and what this device does when it may not. */
import { useCallback, useEffect, useState } from "react";
import type { AccessState, Invite } from "../shared/access";
import { bareIp, isLoopback } from "../shared/addresses";
import { post } from "./api";
import { inApp } from "./native";

/** This device has no key, or no longer. The page that asks for a code also forgets what was saved of the board. */
export const askToSignIn = () => location.replace(`/signin${location.hash}`);

/** The live stream ended, and doesn't say why. When this device was removed, it is over here. */
export async function checkSignedIn(): Promise<void> {
  if (inApp()) return;
  const res = await fetch("/api/access", { cache: "no-store" }).catch(() => null);
  if (res?.status === 401) askToSignIn();
}

/** Where to reach a board. One that knows no address but its own computer's is wherever this page came from. */
export const addressOf = (boardUrl: string): string =>
  (boardUrl.startsWith("http://127.0.0.1") ? window.location.origin : boardUrl).replace(/\/$/, "");

/** Whether that is an address only the computer it runs on can open. */
export function isOnlyHere(address: string): boolean {
  const { hostname } = new URL(address);
  return hostname === "localhost" || isLoopback(bareIp(hostname));
}

/** Who has access, or null while that isn't known. A scoped board doesn't say. */
export function useAccess(): { access: AccessState | null; refresh: () => Promise<void> } {
  const [access, setAccess] = useState<AccessState | null>(null);
  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/access", { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (res.ok) setAccess((await res.json()) as AccessState);
    } catch {
      // What is there stays
    }
  }, []);
  useEffect(() => void refresh(), [refresh]);
  return { access, refresh };
}

export const invite = async () =>
  (await (await post("/api/access/invite", {}, "Couldn't make a code")).json()) as Invite;

export const addAgent = async (name: string) =>
  (await (await post("/api/access/agent", { name }, "Couldn't add that agent")).json()) as { id: string; key: string };

export const addMachine = async (name: string) =>
  (await (await post("/api/access/machine", { name }, "Couldn't add that computer")).json()) as { id: string; key: string };

export const removeAccess = async (id: string) => void (await post("/api/access/remove", { id }, "Couldn't remove that"));
