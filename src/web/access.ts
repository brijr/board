/** Who may use the board from other networks, and what this device does when it may not. */
import { useCallback, useEffect, useState } from "react";
import type { AccessState } from "../shared/access";
import { post } from "./api";
import { inApp } from "./native";
import { forgetCachedState } from "./stateCache";

/** This device has no key, or no longer. Forgets what it saved of the board, and asks for a code. */
export function askToSignIn(): void {
  forgetCachedState();
  // Kept by the service worker, which is only there with https
  if ("caches" in window) void caches.delete("bodo-pictures-v1");
  location.replace(`/signin${location.hash}`);
}

/** The live stream ended, and doesn't say why. When this device was removed, it is over here. */
export async function checkSignedIn(): Promise<void> {
  if (inApp()) return;
  const res = await fetch("/api/access", { cache: "no-store" }).catch(() => null);
  if (res?.status === 401) askToSignIn();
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
  (await (await post("/api/access/invite", {}, "Couldn't make a code")).json()) as { code: string; until: string };

export const addAgent = async (name: string) =>
  (await (await post("/api/access/agent", { name }, "Couldn't add that agent")).json()) as { id: string; key: string };

export const removeAccess = async (id: string) => void (await post("/api/access/remove", { id }, "Couldn't remove that"));
