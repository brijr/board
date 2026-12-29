/** The pages that take the board's place, and those inside Settings, each with an entry of its own in the browser's history. */
import { keepsHistory } from "./back";

/** What can take the board's place. */
export type BoardPage = "tasks" | "settings";

/** The pages inside Settings, by the name on top of each. */
export const SETTINGS_PAGES = {
  notifications: "Notifications",
  busy: "When an agent is busy",
  approvals: "Approvals",
  devices: "Your devices",
  computers: "Computers",
  advanced: "Advanced",
  hooks: "Web hooks",
  manual: "Set up an agent by hand",
  networks: "Other networks",
} as const;

export type SettingsPageId = keyof typeof SETTINGS_PAGES;

export interface Place {
  /** Null on the board itself. */
  page: BoardPage | null;
  /** The pages open inside Settings, the one that shows last. */
  path: readonly SettingsPageId[];
}

const BOARD: Place = { page: null, path: [] };

/** Any other page is one there used to be, or will be, and what it was opened from shows instead. */
export function placeIn(state: unknown): Place {
  const { page, path } = (state ?? {}) as { page?: unknown; path?: unknown };
  if (page === "tasks") return { page, path: [] };
  if (page !== "settings") return BOARD;
  const ids = Array.isArray(path) ? path : [];
  const unknown = ids.findIndex((id) => !Object.hasOwn(SETTINGS_PAGES, id));
  return { page, path: unknown < 0 ? ids : ids.slice(0, unknown) };
}

/** How many pages lie over the board. */
const depth = ({ page, path }: Place): number => (page ? 1 + path.length : 0);
const same = (a: Place, b: Place): boolean => a.page === b.page && a.path.join() === b.path.join();
/** Whether `a` is what you get back to from `b`. */
const isUnder = (a: Place, b: Place): boolean =>
  depth(a) < depth(b) && (a.page === null || (a.page === b.page && a.path.every((id, i) => b.path[i] === id)));

/** The parts of a window it needs. */
type Win = Pick<Window, "history" | "scrollY" | "addEventListener" | "removeEventListener">;

/**
 * Where you are, with the browser's history kept in step, so its back button leaves one page at a time.
 * Going back takes the browser a moment. What shows doesn't wait for that, and neither does what you do next.
 */
export function createPages(win: Win, keeps: () => boolean = keepsHistory) {
  const { history } = win;
  let place = placeIn(history.state);
  // Kept with the page, so it survives a reload. One number is from when there was only one page
  let from: number[] = [history.state?.from ?? 0].flat();
  let goingBack = false;
  const listeners = new Set<() => void>();

  function follow() {
    const [now, inPlace] = [placeIn(history.state), !keeps() || history.state?.inPlace === true];
    const [have, need] = [depth(now), depth(place)];
    if (goingBack || same(now, place)) return;
    const entry = need === 0 ? null : { ...place, from };
    // Without an entry of its own it still survives a reload
    if (inPlace) return history.replaceState(entry && { ...entry, inPlace }, "");
    if (have > need) {
      goingBack = true;
      return history.go(need - have);
    }
    if (have === need) return history.replaceState(entry, "");
    // Or the browser scrolls the page under this one after us on the way back
    history.scrollRestoration = "manual";
    history.pushState(entry, "");
  }

  function show(next: Place) {
    if (same(next, place)) return;
    if (depth(next) > depth(place)) from = [...from.slice(0, depth(place)), win.scrollY];
    place = next;
    follow();
    for (const listener of listeners) listener();
  }

  // A post opened from a page has an entry of its own, and going back from it lands here
  const onPop = () => {
    const now = placeIn(history.state);
    if (depth(now) === 0) history.scrollRestoration = "auto";
    if (goingBack) {
      goingBack = false;
      return follow();
    }
    if (same(now, place)) return;
    place = now;
    for (const listener of listeners) listener();
  };

  return {
    read: () => place,
    /** Where the page you get to from `last` was scrolled to, or its top when it wasn't under that. */
    scrollFrom: (last: Place): number => (isUnder(place, last) ? (from[depth(place)] ?? 0) : 0),
    /** Where the page under this one was scrolled to. */
    scrollUnder: (): number => from[depth(place) - 1] ?? 0,
    subscribe(listener: () => void) {
      if (listeners.size === 0) win.addEventListener("popstate", onPop);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) win.removeEventListener("popstate", onPop);
      };
    },
    /** One of the pages, from its first one. Back from there is the board, whatever was open before. */
    open: (page: BoardPage) => show({ page, path: [] }),
    /** A page inside Settings, over the one that shows. */
    openInside: (id: SettingsPageId) => show({ page: "settings", path: [...place.path, id] }),
    /** Back to what this one was opened from. */
    up: () => show(place.path.length > 0 ? { page: place.page, path: place.path.slice(0, -1) } : BOARD),
    /** Back to the board. */
    close: () => show(BOARD),
  };
}
