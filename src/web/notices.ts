import { useSyncExternalStore } from "react";

/**
 * What Board has to say goes in its header, one thing at a time. Nothing is ever under the header and it
 * never changes size, so no message can cover a question or push its answers away from a finger.
 */
export interface Notice {
  id: number;
  kind: Kind;
  text: string;
  /** Something didn't work. */
  bad?: boolean;
  /** The button beside it. */
  action?: { label: string; run: () => void };
  /** Which question or task it is about. */
  about?: string;
  /** What you wrote or tapped, if it never got there. The page shows it, since the header has no room. */
  lost?: { why: string; words?: string; typed: boolean };
}

/**
 * The most pressing first: an answer can only be taken back for a moment, and an update can wait. `ask` stays until it
 * is over. `browser` offers to confirm this one.
 */
const KINDS = ["undo", "lost", "said", "ask", "browser", "update"] as const;
/** `seen` is one you went to see, which only the page still has. */
type Kind = (typeof KINDS)[number] | "seen";

let notices: readonly Notice[] = [];
let made = 0;
const listeners = new Set<() => void>();
const set = (next: readonly Notice[]) => {
  notices = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function addNotice(notice: Omit<Notice, "id">): number {
  set([...notices, { ...notice, id: ++made }]);
  return made;
}

export const dropNotice = (id: number): void => set(notices.filter((n) => n.id !== id));

/** Says something for a few seconds, instead of what was said before it. */
export function say(text: string, bad = false): void {
  notices = notices.filter((n) => n.kind !== "said");
  addNotice({ kind: "said", text, bad });
}

/** The header has nothing more to say about what didn't get there. The page does. */
export const seeLost = (): void => set(notices.map((n) => (n.kind === "lost" ? { ...n, kind: "seen" } : n)));

export const allNotices = (): readonly Notice[] => notices;

/** The one to show: the last of the most pressing kind there is. */
export const topNotice = (): Notice | undefined =>
  KINDS.map((kind) => notices.findLast((n) => n.kind === kind)).find(Boolean);

export const useNotices = () => useSyncExternalStore(subscribe, allNotices);
export const useTopNotice = () => useSyncExternalStore(subscribe, topNotice);
