/**
 * Quiet hours: between two times of day, where the human is, nothing buzzes but what is urgent.
 * Everything else waits, and is told about in one go once they are over.
 */
import type { NeedsYouItem, QuietHours } from "../shared/types";
import type { BoardDb } from "./db";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const HOURS = "quiet-hours";
/** What came in and hasn't been told about. */
const HELD = "quiet-held";
/** Until somebody turns them on. */
const UNSET: QuietHours = { on: false, from: "00:00", to: "07:00", zone: null };

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

const formats = new Map<string, Intl.DateTimeFormat>();
/** What a clock on the wall there says, as if it were UTC. Throws for a zone nobody knows. */
function wall(zone: string, at: number): number {
  let format = formats.get(zone);
  if (!format) {
    const parts = { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" } as const;
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", calendar: "gregory", numberingSystem: "latn", ...parts });
    formats.set(zone, format);
  }
  const said = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, Number(p.value)]));
  return Date.UTC(said.year!, said.month! - 1, said.day!, said.hour!, said.minute!);
}

/**
 * The first moment that clock says `time` or later. When it is put back it says so twice, and the first
 * counts. When it is put forward over that time, it is the moment it is.
 */
function when(zone: string, time: number): number {
  const ahead = [time - DAY, time + DAY].map((at) => wall(zone, at) - at);
  const latest = time - Math.min(...ahead);
  let at = time - Math.max(...ahead);
  while (at < latest && wall(zone, at) < time) at += MINUTE;
  return at;
}

export interface Quiet {
  start: number;
  end: number;
}

interface QuietAt {
  now: Quiet | null;
  last: Quiet | null;
}
/** They begin and end on the minute, so within one the answer is the same. */
let asked: { key: string; answer: QuietAt } | null = null;

/** The quiet hours it is now, and the last ones that are over. Both are null while they are off. */
export function quietAt({ on, from, to, zone }: QuietHours, at: number): QuietAt {
  if (!on || !zone) return { now: null, last: null };
  const now = Math.floor(at / MINUTE) * MINUTE;
  const key = `${from} ${to} ${zone} ${now}`;
  if (asked?.key === key) return asked.answer;
  const [start, end] = [minutes(from), minutes(to)];
  const today = Math.floor(wall(zone, now) / DAY) * DAY;
  const all = [-2, -1, 0, 1].map((day) => {
    const date = today + day * DAY;
    return { start: when(zone, date + start * MINUTE), end: when(zone, date + end * MINUTE + (end > start ? 0 : DAY)) };
  });
  const answer = {
    now: all.find((q) => q.start <= now && now < q.end) ?? null,
    last: all.findLast((q) => q.end <= now) ?? null,
  };
  asked = { key, answer };
  return answer;
}

/** Whether most people sleep through them. */
export const isNight = ({ from, to }: Pick<QuietHours, "from" | "to">): boolean =>
  from < to ? from <= "03:00" && "03:00" < to : from <= "03:00" || "03:00" < to;

/** Why these can't be the quiet hours, or null. */
export function whyNotQuiet(hours: unknown): string | null {
  const { on, from, to, zone } = (hours ?? {}) as Record<string, unknown>;
  if (typeof on !== "boolean") return "`quietHours.on` must be true or false.";
  if (typeof from !== "string" || typeof to !== "string" || !TIME.test(from) || !TIME.test(to)) return "`quietHours.from` and `quietHours.to` must be times like 07:00.";
  if (from === to) return "Quiet hours can't end at the time they start.";
  try {
    if (typeof zone !== "string") throw zone;
    wall(zone, 0);
    return null;
  } catch {
    return "`quietHours.zone` must be a time zone like Europe/Paris.";
  }
}

/** A computer that just woke up, or a board that just started, hears from the others and finds its network within this. */
export const SETTLE_MS = MINUTE;
/** Waits before trying a phone that couldn't be reached again. The last one repeats. */
const AGAIN = [MINUTE / 2, MINUTE, 5 * MINUTE, 15 * MINUTE];

interface Held {
  items: string[];
  /** Who has been told already, in case Board stops before everybody is. */
  told: string[];
}

/** Everybody who is told but these, and what to call with each who has it. */
export interface Reach {
  told: string[];
  heard: (who: string) => void;
}

/** Tells about these in one go. Says whether trying again could reach more. */
export type TellAll = (items: NeedsYouItem[], waiting: NeedsYouItem[], reach: Reach) => Promise<boolean>;

const urgent = (item: NeedsYouItem) => item.state === "blocked";

/**
 * What came in during the quiet hours. A question that waits here isn't marked as told about, so
 * whatever becomes of this list, it still alerts on its own later.
 */
export class QuietHeld {
  private lastTick = Date.now();
  private awakeSince = Date.now();
  private telling = false;
  private tries = 0;
  private nextTry = 0;
  private stopped = false;

  constructor(
    private db: BoardDb,
    private tellAll: TellAll
  ) {}

  hours(): QuietHours {
    try {
      const kept = JSON.parse(this.db.getSetting(HOURS) ?? "null") as QuietHours | null;
      return kept && whyNotQuiet(kept) === null ? kept : UNSET;
    } catch {
      return UNSET;
    }
  }

  set({ on, from, to, zone }: QuietHours): void {
    this.db.setSetting(HOURS, JSON.stringify({ on, from, to, zone }));
    this.nextTry = 0;
  }

  private held(): Held {
    return (JSON.parse(this.db.getSetting(HELD) || "null") as Held | null) ?? { items: [], told: [] };
  }

  private keep(held: Held): void {
    this.db.setSetting(HELD, held.items.length > 0 ? JSON.stringify(held) : "");
  }

  /** Call every so often, or it takes the computer for asleep. Says whether there is something to tell now. */
  tick(): boolean {
    const now = Date.now();
    if (now - this.lastTick > SETTLE_MS) this.awakeSince = now;
    this.lastTick = now;
    return this.due;
  }

  private get due(): boolean {
    if (this.telling || !this.db.getSetting(HELD) || quietAt(this.hours(), Date.now()).now) return false;
    return !this.settling && Date.now() >= this.nextTry;
  }

  private get settling(): boolean {
    // What another machine says can be heard before the first tick
    const since = Date.now() - this.lastTick > SETTLE_MS ? Date.now() : this.awakeSince;
    return Date.now() - since < SETTLE_MS;
  }

  /** Takes in what waits on the human. Returns what may alert now, and whether anything more is held. */
  sort(items: NeedsYouItem[]): { loud: NeedsYouItem[]; more: boolean } {
    const hours = this.hours();
    const before = this.held();
    if (!hours.on && before.items.length === 0) return { loud: items, more: false };
    const { now: quiet, last } = quietAt(hours, Date.now());
    // Some phones have heard about these, and the rest is too late for it
    if (quiet && before.told.length > 0 && !this.telling) {
      this.finish(before.items, items);
      return this.sort(items);
    }
    // Another machine may only get round to saying what it asked meanwhile
    const during = quiet ?? (this.settling ? last : null);
    const isFrom = (q: Quiet, at: number) => q === quiet || (at >= q.start && at < q.end);
    const held = new Set(before.items);
    const loud: NeedsYouItem[] = [];
    for (const item of items) {
      const comesNow = during && isFrom(during, Date.parse(item.createdAt)) && !held.has(item.id) && !this.db.wasAlerted(item.id);
      if (comesNow) held.add(item.id);
      if (urgent(item) || !held.has(item.id)) loud.push(item);
    }
    const more = held.size > before.items.length;
    if (more) this.keep({ ...before, items: [...held] });
    return { loud, more };
  }

  /** When the human could first hear about something from then. */
  heardAt(at: number): number {
    const { now, last } = quietAt(this.hours(), Date.now());
    return [now, last].find((q) => q && at >= q.start && at < q.end)?.end ?? at;
  }

  /** How long until the human hears about something that isn't urgent (ms), or null when that is right away. */
  left(): number | null {
    const { now } = quietAt(this.hours(), Date.now());
    return now && now.end - Date.now();
  }

  /** Once the quiet hours are over, tells about what came in and is still open. `items` is all that waits. */
  async morning(items: NeedsYouItem[]): Promise<void> {
    if (!this.due) return;
    const held = this.held();
    const open = items.filter((i) => held.items.includes(i.id));
    if (open.length === 0) return this.finish(held.items, open);
    // Kept right away, so nobody hears it twice when Board stops before everybody has
    const heard = (who: string) => {
      const { items, told } = this.held();
      if (!this.stopped) this.keep({ items, told: [...told, who] });
    };
    this.telling = true;
    try {
      const missed = await this.tellAll(open, items, { told: held.told, heard });
      if (this.stopped) return;
      if (!missed) return this.finish(held.items, open);
      this.nextTry = Date.now() + AGAIN[Math.min(this.tries++, AGAIN.length - 1)]!;
    } finally {
      this.telling = false;
    }
  }

  /** They are told about, or were closed before that. One on a machine that is asleep alerts when it is back. */
  private finish(ids: string[], open: NeedsYouItem[]): void {
    const here = new Set(open.map((i) => i.id));
    for (const id of ids) if (here.has(id) || id.startsWith("post:")) this.db.markAlertNotified(id);
    this.keep({ items: this.held().items.filter((id) => !ids.includes(id)), told: [] });
    [this.tries, this.nextTry] = [0, 0];
  }

  stop(): void {
    this.stopped = true;
  }
}
