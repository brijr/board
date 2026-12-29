/** What waits for the human to confirm on this device, each on a card in the stack, and when one may go on top. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorText, post } from "./api";
import { type Confirm, confirmsFrom } from "./cards";
import { readDevices, useDevices } from "./device";
import { haptic } from "./haptics";
import { addNotice, dropNotice, say } from "./notices";

/** This soon after you got here, nobody has read the top card yet. */
const JUST_CAME_MS = 1000;
/** Its card is there by then, if it is on the screen at all. */
const NOTICE_AFTER_MS = 400;

/** Goes by whether you only just got here, so that nothing takes the place of a card you are at. */
export class Visit {
  private since = -Infinity;
  private touched = false;
  private known = new Set<string>();

  came(now: number): void {
    this.since = now;
    this.touched = false;
  }

  /** The page has what waits now. You can have been at what it showed before that. */
  loaded(now: number): void {
    if (!this.touched) this.since = now;
  }

  /** You touched something, or opened a card yourself. */
  busy(): void {
    this.since = -Infinity;
    this.touched = true;
  }

  /** Those that may go on top now. Each gets one chance, and waits its turn after that. */
  first(ids: string[], now: number): string[] {
    const fresh = ids.filter((id) => !this.known.has(id));
    for (const id of fresh) this.known.add(id);
    return now - this.since < JUST_CAME_MS ? fresh : [];
  }
}

/**
 * Has Board hear once from a page that opens, whatever waits, so that opening it is enough for a phone to count.
 * `asks` is whether the page asks about devices anyway.
 */
export function sayHello(hello: () => unknown): (live: boolean, asks: boolean) => void {
  let said = false;
  return (live, asks) => {
    if (!live || said) return;
    said = true;
    if (!asks) hello();
  };
}

export type Said = number | boolean | null;

interface Options {
  /** What Board says about them. Changes when they do. */
  stamp: string | undefined;
  /** False while the page only shows what was saved from last time. */
  live: boolean;
  /** Puts one on top, unless somebody is in the middle of something there. */
  onFirst: (id: string) => void;
}

export function useConfirms({ stamp, live, onFirst }: Options) {
  const { devices, refresh } = useDevices(stamp, stamp !== undefined);
  const [hello] = useState(() => sayHello(readDevices));
  useEffect(() => hello(live, stamp !== undefined), [hello, live, stamp]);
  /** Those you just answered, which Board may still have. */
  const [said, setSaid] = useState<readonly string[]>([]);
  const cards = useMemo(
    () => confirmsFrom(devices ? [...devices.asks, ...devices.changes] : []).filter((c) => !said.includes(c.id)),
    [devices, said]
  );
  const ids = cards.map((c) => c.id).join();

  const [visit] = useState(() => new Visit());
  const offer = useRef(() => {});
  offer.current = () => {
    // One that comes while you are away is looked at when you are back
    if (live && !document.hidden) for (const id of visit.first(cards.map((c) => c.id), performance.now()).slice(0, 1)) onFirst(id);
  };
  useEffect(() => {
    const busy = () => visit.busy();
    const seen = () => {
      if (document.hidden) return;
      visit.came(performance.now());
      offer.current();
    };
    window.addEventListener("pointerdown", busy, true);
    window.addEventListener("keydown", busy, true);
    window.addEventListener("wheel", busy, { passive: true });
    document.addEventListener("visibilitychange", seen);
    return () => {
      window.removeEventListener("pointerdown", busy, true);
      window.removeEventListener("keydown", busy, true);
      window.removeEventListener("wheel", busy);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [visit]);
  useEffect(() => {
    if (live) visit.loaded(performance.now());
  }, [live, visit]);
  // Outside the effect, where it can move the page at once
  useEffect(() => queueMicrotask(() => offer.current()), [ids, live]);

  // One that ran out goes away, also when Board has nothing else to say
  const until = Math.min(...cards.map((c) => Date.parse(c.ask.until)));
  useEffect(() => {
    if (until === Infinity) return;
    const timer = setTimeout(() => void refresh(), Math.max(0, until - Date.now()) + 500);
    return () => clearTimeout(timer);
  }, [until, refresh]);

  /** Its card goes at once, and is back if Board didn't hear it. */
  async function answer({ id, ask }: Confirm, what: Said): Promise<void> {
    haptic("light");
    setSaid((s) => [...s, id]);
    try {
      if ("numbers" in ask) {
        const res = await post("/api/devices/answer", { id: ask.id, number: what }, "Couldn't say that");
        const { device } = (await res.json()) as { device: unknown };
        // Short, since the header of a phone has two lines, and a name can be as long as it wants
        if (device) say("That browser counts as you now");
        else if (what !== null) say("That was another number. Try again there.");
        else say("That browser doesn’t count as you");
      } else {
        await post("/api/devices/allow", { id: ask.id, yes: what }, "Couldn't say that");
        say(what ? "Allowed" : "Not allowed, so nothing changed");
      }
    } catch (err) {
      setSaid((s) => s.filter((other) => other !== id));
      say(errorText(err), true);
    }
    await refresh();
  }

  return { cards, answer, busy: useCallback(() => visit.busy(), [visit]) };
}

/** While one waits where you can't see it, the header says so. */
export function useConfirmNotice(card: Confirm | undefined, show: (id: string) => void): void {
  const run = useRef(show);
  run.current = show;
  const id = card?.id;
  useEffect(() => {
    if (!card || !id) return;
    let notice: number | null = null;
    const timer = setTimeout(() => {
      const text = "numbers" in card.ask ? "Is this you?" : "Allow this?";
      notice = addNotice({ kind: "ask", text, about: card.ask.from, action: { label: "Show", run: () => run.current(id) } });
    }, NOTICE_AFTER_MS);
    return () => {
      clearTimeout(timer);
      if (notice !== null) dropNotice(notice);
    };
    // The same one again says the same
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
}
