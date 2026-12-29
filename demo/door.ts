/**
 * Counts the boards that are opened, in one place for all of Cloudflare's, so whatever anybody does the demo
 * can't cost more than it may. Nobody gets so many of them that others find it full.
 */
import { createHash } from "node:crypto";

const DAY_MS = 24 * 3600_000;
/** Each costs at most a tenth of a cent (`MOST_PER_BOARD`), so a day costs at most 15 dollars. */
export const MOST = { hour: 3_000, day: 15_000 };
const SPANS = [["hour", 3600_000], ["day", DAY_MS]] as const;
/** How much of that one home, one owner of many addresses and one provider get. */
const SHARES = [1 / 50, 1 / 15, 1 / 5];

interface Storage {
  sql: { exec(query: string, ...values: Array<string | number>): { toArray(): Array<Record<string, unknown>> } };
  setAlarm(at: number): Promise<void>;
}

export class Door {
  private sql: Storage["sql"];

  constructor(private room: { storage: Storage }) {
    this.sql = room.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS opened (who TEXT, until INTEGER, boards INTEGER, PRIMARY KEY (who, until)) WITHOUT ROWID");
    this.sql.exec("CREATE TABLE IF NOT EXISTS salt (until INTEGER, value TEXT)");
  }

  async fetch(req: Request): Promise<Response> {
    const has = this.hasRoom((req.headers.get("x-from") ?? "").split(" "), req.method === "POST");
    return new Response(null, { status: has ? 204 : 503 });
  }

  /** What was counted, and what the networks were scrambled with, go when the day is over. */
  async alarm(): Promise<void> {
    this.forget(Date.now());
  }

  private hasRoom(networks: string[], takes: boolean): boolean {
    const now = Date.now();
    const salt = this.salt(now);
    const names = networks.map((name, i) => createHash("sha256").update(`${salt} ${i} ${name}`).digest("base64url").slice(0, 16));
    const counts = SPANS.flatMap(([span, ms]) =>
      ["everybody", ...names].map((name, i) => ({ who: `${span} ${name}`, until: (Math.floor(now / ms) + 1) * ms, most: MOST[span] * (SHARES[i - 1] ?? 1) }))
    );
    for (const { who, until, most } of counts) {
      const [row] = this.sql.exec("SELECT boards FROM opened WHERE who = ? AND until = ?", who, until).toArray();
      if (row && Number(row.boards) >= most) return false;
    }
    if (takes) {
      for (const { who, until } of counts) {
        this.sql.exec("INSERT INTO opened VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET boards = boards + 1", who, until);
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
    this.sql.exec("DELETE FROM opened WHERE until <= ?", now);
    this.sql.exec("DELETE FROM salt WHERE until <= ?", now);
  }
}

/** There is one. */
export interface DoorOf {
  idFromName(name: string): object;
  get(id: object): { fetch(req: Request): Promise<Response> };
}

/** Whether one more board can be opened from there, and with `takes` it counts. No answer is a no. */
export async function hasRoom(door: DoorOf, from: string, takes: boolean): Promise<boolean> {
  try {
    const req = new Request("https://door/", { method: takes ? "POST" : "GET", headers: { "x-from": from } });
    return (await door.get(door.idFromName("door")).fetch(req)).ok;
  } catch {
    return false;
  }
}
