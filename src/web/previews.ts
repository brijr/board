import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { hasPreview, type LinkPreview } from "../shared/previews";
import type { Post } from "../shared/types";
import { asMe, useConfirmed, whatItLacks } from "./device";

export interface Previews {
  /** Where the board is, which says what its own network is called. */
  boardUrl?: string;
  /** What it found out about links, by address. */
  found: Record<string, LinkPreview>;
}
export const PreviewsContext = createContext<Previews>({ found: {} });

const TRY_AGAIN_MS = 5000;
/**
 * Gets what the board's live state holds back, which can't say which browser it goes to. `held` is what it says about
 * that. `missing` is whether Board has to know this browser first.
 */
export function useHeldPreviews(held: string | undefined): { mine: Record<string, LinkPreview>; missing: boolean } {
  const confirmed = useConfirmed();
  const [got, setGot] = useState<{ mine: Record<string, LinkPreview>; missing: boolean }>({ mine: {}, missing: false });
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!held) return;
    let over = false;
    let again: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      const res = await asMe("/api/previews", { cache: "no-store" });
      const missing = (await whatItLacks(res))?.missing === "device";
      if (!res.ok && !missing) throw new Error(`Board said ${res.status}`);
      const mine = missing ? {} : ((await res.json()) as { previews: Record<string, LinkPreview> }).previews;
      if (!over) setGot({ mine, missing });
    };
    ask().catch(() => over || (again = setTimeout(() => setTries((n) => n + 1), TRY_AGAIN_MS)));
    return () => {
      over = true;
      clearTimeout(again);
    };
  }, [held, confirmed, tries]);
  return { mine: got.mine, missing: held !== undefined && got.missing };
}

/**
 * Whether each post had its link's picture when it was first drawn here. One that comes later would
 * push the posts under it down while you read them, so it waits until you have looked away.
 */
const had = new Map<string, boolean>();
const readers = new Set<() => void>();
let looks = 0;
const lookAgain = () => {
  looks++;
  for (const read of readers) read();
};
globalThis.document?.addEventListener("visibilitychange", () => {
  if (!document.hidden) return;
  had.clear();
  lookAgain();
});

const failed = new Set<string>();
/** One that can't be shown leaves no hole: the link gets its line instead. */
export function pictureFailed(id: string): void {
  failed.add(id);
  lookAgain();
}
const subscribe = (read: () => void) => (readers.add(read), () => void readers.delete(read));

export interface LinkIn {
  url: string;
  boardUrl?: string;
  found?: LinkPreview;
  /** Whether its picture shows. Never beside a post's own pictures. */
  pictured: boolean;
}

/** Gives what to show of a post's link, or null when it has none to show. */
export function usePreviews(): (p: Post) => LinkIn | null {
  const { boardUrl, found: all } = useContext(PreviewsContext);
  useSyncExternalStore(subscribe, () => looks);
  return (p) => {
    if (!hasPreview(p)) return null;
    const url = p.actionUrl!;
    const found = all[url];
    const has = Boolean(found?.image) && !failed.has(found!.image!.id) && found!.postId === p.id && p.images.length === 0;
    if (!had.has(p.id)) had.set(p.id, has);
    return { url, boardUrl, found, pictured: has && had.get(p.id)! };
  };
}
