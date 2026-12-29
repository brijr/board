/**
 * Counts what the boards cost, in one place for all of Cloudflare's. A board asks here before it spends anything,
 * so what is counted is never less than what they cost, and they can't cost more than they may. A network gets
 * only a share of what the others leave, so it takes very many of them to leave nothing for the next visitor.
 */
import { createHash } from "node:crypto";

const DAY_MS = 24 * 3600_000;
/** In millionths of a dollar, as everything here: 15 dollars a day, and no more than 3 of them in one hour. */
export const MOST = { hour: 3_000_000, day: 15_000_000 };
/** What a board asks for to be opened. Most need as much again. */
export const FIRST = 50;
const SPANS = [["hour", 3600_000], ["day", DAY_MS]] as const;
/** What a provider gets of what all others leave, a block of what the rest of its provider does, and a home of what the rest of its block does. */
const SHARES = [1 / 5, 1 / 3, 1 / 4];

interface Storage {
  sql: { exec(query: string, ...values: Array<string | number>): { toArray(): Array<Record<string, unknown>> } };
  setAlarm(at: number): Promise<void>;
}

export class Door {
  private sql: Storage["sql"];

  constructor(private room: { storage: Storage }) {
    this.sql = room.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS spent (who TEXT, until INTEGER, cost REAL, PRIMARY KEY (who, until)) WITHOUT ROWID");
    this.sql.exec("CREATE TABLE IF NOT EXISTS salt (until INTEGER, value TEXT)");
  }

  async fetch(req: Request): Promise<Response> {
    const takes = Number(req.headers.get("x-takes") ?? 0);
    const has = this.hasRoom((req.headers.get("x-from") ?? "").split(" "), takes);
    return new Response(null, { status: has ? 204 : 503 });
  }

  /** What was counted, and what the networks were scrambled with, go when the day is over. */
  async alarm(): Promise<void> {
    this.forget(Date.now());
  }

  private hasRoom(networks: string[], takes: number): boolean {
    const now = Date.now();
    const salt = this.salt(now);
    // From the widest to the narrowest
    const names = networks.map((name, i) => createHash("sha256").update(`${salt} ${i} ${name}`).digest("base64url").slice(0, 16)).reverse();
    const counts = SPANS.map(([span, ms]) => {
      const until = (Math.floor(now / ms) + 1) * ms;
      return ["everybody", ...names].map((name) => {
        const who = `${span} ${name}`;
        const [row] = this.sql.exec("SELECT cost FROM spent WHERE who = ? AND until = ?", who, until).toArray();
        return { who, until, cost: Number(row?.cost ?? 0), most: MOST[span] };
      });
    });
    for (const span of counts) {
      for (const [i, one] of span.entries()) {
        const around = span[i - 1];
        if (around) one.most = SHARES[i - 1]! * (around.most - (around.cost - one.cost));
        if (one.cost + (takes || FIRST) > one.most) return false;
      }
    }
    if (takes > 0) {
      for (const { who, until } of counts.flat()) {
        this.sql.exec("INSERT INTO spent VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET cost = cost + excluded.cost", who, until, takes);
      }
    }
    return true;
  }

  /** New every day, so nobody can tell from the counts who came back. */
  private salt(now: number): string {
    const [row] = this.sql.exec("SELECT value FROM salt WHERE until > ?", now).toArray();
    if (row) return String(row.value);
    this.forget(now);
    const until = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
    const value = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    this.sql.exec("INSERT INTO salt VALUES (?, ?)", until, value);
    void this.room.storage.setAlarm(until);
    return value;
  }

  private forget(now: number): void {
    this.sql.exec("DELETE FROM spent WHERE until <= ?", now);
    this.sql.exec("DELETE FROM salt WHERE until <= ?", now);
  }
}

/** There is one. */
export interface DoorOf {
  idFromName(name: string): object;
  get(id: object): { fetch(req: Request): Promise<Response> };
}

/** The longest that a board waits for anything, as it is awake for as long. */
export const LONGEST_MS = 5_000;

/** What comes of it, or an error when it takes too long. */
export async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("It took too long.")), LONGEST_MS)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Whether a board may cost that much more, and then it counts. Without `takes` whether one more could be opened. No answer is a no. */
export async function hasRoom(door: DoorOf, from: string, takes = 0): Promise<boolean> {
  const over = new AbortController();
  try {
    const req = new Request("https://door/", { headers: { "x-from": from, "x-takes": String(takes) }, signal: over.signal });
    return (await inTime(door.get(door.idFromName("door")).fetch(req))).ok;
  } catch {
    over.abort();
    return false;
  }
}
