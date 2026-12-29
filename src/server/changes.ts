/**
 * What the human allows on their phone before it happens: a standing yes, and giving somebody access. A browser on a
 * computer can be driven by an agent there, and a phone can't.
 */
import { type AlwaysKind, alwaysLabel } from "../shared/always";
import { type ChangeAsk, deviceLabel, type KnownDevice } from "../shared/devices";
import { keepLength, random } from "./access";

const MINUTE = 60_000;
/** How long there is to allow something, and then how long the browser has to go on with it. */
export const CHANGE_MINUTES = 5;
const MAX_OPEN = 5;

export type Change =
  | { kind: "always-yes"; repo: string; act: AlwaysKind }
  | { kind: "invite" }
  | { kind: "agent" | "machine"; name: string }
  | { kind: "t3"; host: string }
  | { kind: "answers-from-anywhere" };

/** A name in a sentence that decides something, without what could make it read as another one. */
const quoted = (name: string) => `“${name.replace(/[\p{C}\p{Z}“”"]+/gu, " ").trim().slice(0, 60)}”`;

/** What the human allows, the way the phone says it. */
export function inWords(change: Change): string {
  switch (change.kind) {
    case "always-yes":
      return `Always yes to ${alwaysLabel(change.act, quoted(change.repo))}`;
    case "invite":
      return "A code that signs a new device in as you";
    case "agent":
      return `A key to Board for an agent called ${quoted(change.name)}`;
    case "machine":
      return `A key to Board for a computer called ${quoted(change.name)}`;
    case "t3":
      return `Letting Board into T3 on ${quoted(change.host)}`;
    case "answers-from-anywhere":
      return "Answers that aren’t from your devices";
  }
}

interface Open {
  id: string;
  by: string;
  from: string;
  change: string;
  what: string;
  since: number;
  until: number;
  state: "open" | "yes" | "no";
  /** Carries it out. It happens once, when the human allows it. */
  apply?: () => void;
}

/**
 * How something stands that a browser asked before. "over" is that nobody said anything in time, and "gone" that Board
 * can't say: it was started again since, or that one went through already.
 */
export type Standing = "open" | "yes" | "no" | "over" | "gone";
/** How long one that ran out is still known as that. A browser that was closed meanwhile only asks when it is back. */
const KNOWN_MS = 60 * MINUTE;

/** Only in memory: after a restart it is asked again. */
export class Changes {
  private asks: Open[] = [];
  private made = 0;

  constructor(private changed: () => void) {}

  /** Another one each time that what is open changes, or empty while nothing is. */
  stamp(): string {
    return this.open().length > 0 ? String(this.made) : "";
  }

  private open(): Open[] {
    const now = Date.now();
    for (const ask of this.asks) keepLength(ask, now);
    this.asks = this.asks.filter((a) => a.until + (a.state === "open" ? KNOWN_MS : 0) > now);
    return this.asks.filter((a) => a.state === "open" && a.until > now);
  }

  /** What to allow, the last one first. */
  list(): ChangeAsk[] {
    return this.open().map(shown).reverse();
  }

  /**
   * Asks for exactly this, or finds that this browser already did. `apply` is run once it is allowed, for what
   * doesn't need the browser any more by then. Null when it has too much waiting.
   */
  ask(by: KnownDevice, change: Change, apply?: () => void): { ask: ChangeAsk; isNew: boolean } | null {
    const key = JSON.stringify(change);
    const mine = this.open().filter((a) => a.by === by.id);
    const same = mine.find((a) => a.change === key);
    if (same) return { ask: shown(same), isNew: false };
    if (mine.length >= MAX_OPEN) return null;
    const now = Date.now();
    const ask: Open = {
      id: random(16), by: by.id, from: deviceLabel(by), change: key, what: inWords(change), apply,
      since: now, until: now + CHANGE_MINUTES * MINUTE, state: "open",
    };
    this.asks.push(ask);
    this.update();
    return { ask: shown(ask), isNew: true };
  }

  /**
   * How it stands with something this browser asked. A yes is good once, for exactly what was asked. What was carried
   * out already can be asked about again, and isn't done again.
   */
  use(id: string, by: KnownDevice, change: Change): { state: Standing; ask?: ChangeAsk } {
    this.open();
    const ask = this.asks.find((a) => a.id === id && a.by === by.id && a.change === JSON.stringify(change));
    if (!ask) return { state: "gone" };
    if (ask.state === "open" && ask.until <= Date.now()) return { state: "over" };
    const isDone = ask.state === "yes" && ask.apply !== undefined;
    if (ask.state !== "open" && !isDone) this.asks = this.asks.filter((a) => a !== ask);
    return { state: ask.state, ask: shown(ask) };
  }

  /** The human's word on it, from their phone. False when it no longer waits. */
  answer(id: string, yes: boolean): boolean {
    const ask = this.open().find((a) => a.id === id);
    if (!ask) return false;
    ask.state = yes ? "yes" : "no";
    ask.since = Date.now();
    ask.until = ask.since + CHANGE_MINUTES * MINUTE;
    if (yes) ask.apply?.();
    this.update();
    return true;
  }

  /** The browser no longer wants it, or is no longer the human's. */
  drop(by: string, id?: string): void {
    const before = this.asks.length;
    this.asks = this.asks.filter((a) => a.by !== by || (id !== undefined && a.id !== id));
    if (this.asks.length !== before) this.update();
  }

  private update(): void {
    this.made++;
    this.changed();
  }
}

const shown = ({ id, what, from, until }: Open): ChangeAsk => ({ id, what, from, until: new Date(until).toISOString() });
