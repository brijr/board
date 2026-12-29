/**
 * Which phones and browsers are the human's own. What an agent sends can say anything, so Board goes by
 * where it came from: a phone by the device Tailscale says has that address, and a browser by a key that
 * it got once the human confirmed it on another device.
 */
import type { Database } from "bun:sqlite";
import { randomInt, timingSafeEqual } from "node:crypto";
import { type DeviceAsk, type DeviceKind, deviceLabel, type KnownDevice, type MyAsk } from "../shared/devices";
import { Guesses, hash, keepLength, type Lasting, random } from "./access";

const MINUTE = 60_000;
/** How long there is to confirm a browser. */
export const ASK_MINUTES = 5;
/** At once, from as many computers. */
const MAX_ASKS = 3;
/** The longest wait after too many tries. An agent on the same computer can bring it about for the human. */
const MAX_WAIT_MS = MINUTE;

/**
 * How long a computer can't ask after the human said no there, by how often they did in a day. The first may only have
 * been in the way of their own browser, which can ask right after it.
 */
const QUIET_AFTER_NO = [0, 10 * MINUTE];

/** The computer something is on. */
export interface Place {
  /** What Tailscale calls it, or "here" for the one Board runs on. Null when it doesn't say. */
  node: string | null;
  ip: string;
  name: string;
}

interface Row {
  id: string;
  kind: DeviceKind;
  name: string;
  node: string | null;
  addresses: string;
  computer: string | null;
  hash: Uint8Array | null;
  since: KnownDevice["since"];
  created_at: string;
  used_at: string | null;
  off_at: string | null;
}

const shown = (row: Row): KnownDevice => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  computer: row.computer,
  since: row.since,
  createdAt: row.created_at,
  usedAt: row.used_at,
  ...(row.off_at !== null && { off: true as const }),
});

/** A key for a browser. What Board keeps of it is only good to recognise it. */
const newKey = () => {
  const id = random(8);
  const secret = random(32);
  return { id, key: `device_${id}_${secret}`, hash: hash(secret) };
};
const readKey = (key: string) => /^device_([a-z0-9]{8})_([a-z0-9]{32})$/.exec(key);

export class Devices {
  /** Goes up each time that one is added, changed or removed here. */
  changes = 0;
  private noted = new Map<string, number>();
  private complained = false;

  constructor(private db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        -- What Tailscale calls the phone, or the computer that the browser is on
        node TEXT,
        -- Where that was last, for while Tailscale doesn't answer
        addresses TEXT NOT NULL,
        computer TEXT,
        hash BLOB,
        since TEXT NOT NULL,
        created_at TEXT NOT NULL,
        used_at TEXT,
        -- A phone would come back by itself, so one that doesn't count stays here
        off_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_phone ON devices(node) WHERE kind = 'phone';
      CREATE TABLE IF NOT EXISTS device_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      -- In the file, so it also holds for what the command line or an older version removes
      CREATE TRIGGER IF NOT EXISTS had_a_device AFTER DELETE ON devices BEGIN
        INSERT OR REPLACE INTO device_settings (key, value) VALUES ('had-one', '1');
      END;
      CREATE TRIGGER IF NOT EXISTS had_a_person AFTER DELETE ON keys WHEN OLD.kind = 'person' BEGIN
        INSERT OR REPLACE INTO device_settings (key, value) VALUES ('had-one', '1');
      END;
    `);
  }

  /** Writes down what is only good to know. When the file can't be written, the human's devices still count. */
  private note(sql: string, ...values: string[]): boolean {
    try {
      this.db.query(sql).run(...values);
      return true;
    } catch (err) {
      if (!this.complained) console.error("Board can't write to its access file:", err instanceof Error ? err.message : err);
      this.complained = true;
      return false;
    }
  }

  private rows(where = "", ...values: string[]): Row[] {
    return this.db.query(`SELECT * FROM devices ${where} ORDER BY coalesce(used_at, created_at) DESC, rowid DESC`).all(...values) as Row[];
  }

  /** The ones used last first. */
  list(): KnownDevice[] {
    return this.rows().map(shown);
  }

  get(id: string): KnownDevice | null {
    return this.rows("WHERE id = ?", id).map(shown)[0] ?? null;
  }

  /** The phones that count, with what Tailscale calls them. */
  phones(): Array<KnownDevice & { node: string }> {
    return this.rows("WHERE kind = 'phone' AND off_at IS NULL").map((row) => ({ ...shown(row), node: row.node! }));
  }

  /** Whether the human said that a phone isn't theirs. */
  isOff(node: string): boolean {
    return this.rows("WHERE kind = 'phone' AND node = ?", node).some((row) => row.off_at !== null);
  }

  /** The phone that Tailscale says has this address. Added when Board sees it for the first time. Null when it can't be. */
  phone(node: string, name: string, addresses: string[]): { device: KnownDevice; isNew: boolean } | null {
    const now = new Date().toISOString();
    const known = this.rows("WHERE kind = 'phone' AND node = ?", node)[0];
    if (!known) {
      const id = random(8);
      const added = this.note(
        `INSERT INTO devices (id, kind, name, node, addresses, since, created_at) VALUES (?, 'phone', ?, ?, ?, 'phone', ?)`,
        id, name || "iPhone", node, JSON.stringify(addresses), now
      );
      if (!added) return null;
      this.changes++;
      return { device: this.get(id)!, isNew: true };
    }
    const at = JSON.stringify(addresses);
    if (known.addresses !== at || (name && known.name !== name)) {
      if (this.note(`UPDATE devices SET addresses = ?, name = ? WHERE id = ?`, at, name || known.name, known.id)) this.changes++;
    }
    return { device: this.get(known.id)!, isNew: false };
  }

  /** The phone that had this address when Tailscale last said. */
  phoneWasAt(ip: string): KnownDevice | null {
    const row = this.rows("WHERE kind = 'phone'").find((row) => (JSON.parse(row.addresses) as string[]).includes(ip));
    return row ? shown(row) : null;
  }

  addBrowser(browser: { id: string; hash: Uint8Array; name: string; place: Place; since: KnownDevice["since"] }): KnownDevice {
    const { id, name, place, since } = browser;
    this.db
      .query(
        `INSERT INTO devices (id, kind, name, node, addresses, computer, hash, since, created_at)
         VALUES (?, 'browser', ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, name, place.node, JSON.stringify([place.ip]), place.name, browser.hash, since, new Date().toISOString());
    this.changes++;
    return this.get(id)!;
  }

  /** Whose key this is, or null. It is only good on the computer it was made for. */
  check(key: string, place: Place): KnownDevice | null {
    const [, id = "", secret = ""] = readKey(key) ?? [];
    const row = this.rows("WHERE id = ? AND kind = 'browser'", id)[0];
    if (!row?.hash || !timingSafeEqual(hash(secret), row.hash)) return null;
    const there = row.node !== null && place.node !== null ? row.node === place.node : (JSON.parse(row.addresses) as string[]).includes(place.ip);
    if (!there) return null;
    // It can have another address by the time that Tailscale doesn't answer
    if (row.addresses !== JSON.stringify([place.ip]) && place.node !== null) {
      this.note(`UPDATE devices SET addresses = ? WHERE id = ?`, JSON.stringify([place.ip]), id);
    }
    return shown(row);
  }

  /** Written down at most once a minute. */
  used(id: string): void {
    const now = Date.now();
    if (now - (this.noted.get(id) ?? 0) < MINUTE) return;
    this.noted.set(id, now);
    this.note(`UPDATE devices SET used_at = ? WHERE id = ?`, new Date(now).toISOString(), id);
  }

  /** It no longer counts, nor do the codes that were made on it. */
  remove(id: string): KnownDevice | null {
    const device = this.get(id);
    if (!device) return null;
    this.db.query(`DELETE FROM codes WHERE key_id = ?`).run(id);
    if (device.kind === "phone") this.db.query(`UPDATE devices SET off_at = ? WHERE id = ?`).run(new Date().toISOString(), id);
    else this.db.query(`DELETE FROM devices WHERE id = ?`).run(id);
    this.changes++;
    return device;
  }

  /** A phone that was removed counts again. */
  restore(id: string): boolean {
    this.changes++;
    return this.db.query(`UPDATE devices SET off_at = NULL WHERE id = ?`).run(id).changes > 0;
  }

  /**
   * Whether Board has never known a device. The first browser needs nobody to confirm it, but the next one
   * after the last was removed does: that could be anybody.
   */
  isEmpty(): boolean {
    if (this.setting("had-one") !== null) return false;
    return this.db.query(`SELECT 1 FROM devices UNION ALL SELECT 1 FROM keys WHERE kind = 'person' LIMIT 1`).get() === null;
  }

  setting(key: string): string | null {
    return (this.db.query(`SELECT value FROM device_settings WHERE key = ?`).get(key) as { value: string } | null)?.value ?? null;
  }

  set(key: string, value: string | null): void {
    if (value === null) this.db.query(`DELETE FROM device_settings WHERE key = ?`).run(key);
    else this.db.query(`INSERT INTO device_settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2`).run(key, value);
    this.changes++;
  }
}

interface OpenAsk {
  id: string;
  hash: Uint8Array;
  name: string;
  place: Place;
  number: number;
  numbers: number[];
  since: number;
  until: number;
  state: Exclude<MyAsk["state"], "over">;
}

/** Why nobody can be asked right now: the computer tried too often or was told no, it already waits, or too many others do. */
export type NoAsk = { wait: number; saidNo?: true } | { waits: string } | { full: true };

/** What a computer goes by, for as long as it asks. */
export const computerOf = ({ node, ip }: Place) => node ?? ip;

/** Browsers that wait to be confirmed. Only in memory: after a restart a browser asks again. */
export class DeviceAsks {
  private asks: OpenAsk[] = [];
  /** An agent could ask again and again until somebody taps the right one. */
  private tries = new Guesses(5, 10_000, Date.now, MAX_WAIT_MS);
  private noes = new Map<string, Lasting & { count: number }>();
  private changes = 0;

  constructor(
    private devices: Devices,
    private pick: (from: number, to: number) => number = randomInt
  ) {}

  /** Another one each time that what is open changes, or empty while nothing is. */
  stamp(): string {
    return this.open().length > 0 ? String(this.changes) : "";
  }

  /**
   * Asks, with the key that starts to count once it is confirmed. One computer has one that waits, and
   * nobody's makes another go away.
   */
  ask(name: string, place: Place): { key: string; mine: MyAsk } | NoAsk {
    const from = computerOf(place);
    const open = this.open();
    const there = open.find((a) => computerOf(a.place) === from);
    if (there) return { waits: deviceLabel({ name: there.name, computer: there.place.name }) };
    const quiet = this.quietFor(from);
    if (quiet > 0) return { wait: quiet, saidNo: true };
    if (open.length >= MAX_ASKS) return { full: true };
    const wait = this.tries.wait(from);
    if (wait > 0) return { wait };
    this.tries.missed(from);
    const made = newKey();
    // None that is on somebody else's screen, so the number that the human sees is never in another question
    const taken = new Set(open.flatMap((a) => a.numbers));
    const numbers: number[] = [];
    while (numbers.length < 3) {
      const n = this.pick(10, 100);
      if (!taken.has(n) && !numbers.includes(n)) numbers.push(n);
    }
    const now = Date.now();
    this.asks.push({
      id: made.id, hash: made.hash, name, place, numbers, number: numbers[this.pick(0, 3)]!,
      since: now, until: now + ASK_MINUTES * MINUTE, state: "open",
    });
    this.changes++;
    return { key: made.key, mine: this.mine(made.key)! };
  }

  /** Seconds until this computer may ask again after a no. */
  private quietFor(from: string): number {
    const no = this.noes.get(from);
    if (!no) return 0;
    keepLength(no, Date.now());
    return Math.max(0, Math.ceil((no.until - Date.now()) / 1000));
  }

  private saidNo(from: string): void {
    const now = Date.now();
    const before = this.noes.get(from);
    const count = before && now - before.since < 24 * 60 * MINUTE ? before.count + 1 : 1;
    this.noes.set(from, { count, since: now, until: now + QUIET_AFTER_NO[Math.min(count, QUIET_AFTER_NO.length) - 1]! });
  }

  private open(): OpenAsk[] {
    const now = Date.now();
    for (const ask of this.asks) keepLength(ask, now);
    this.asks = this.asks.filter((a) => now - a.until < 10 * MINUTE);
    return this.asks.filter((a) => a.state === "open" && a.until > now);
  }

  list(): DeviceAsk[] {
    return this.open().map(({ id, name, place, numbers, until }) => ({
      id, from: deviceLabel({ name, computer: place.name }), numbers, until: new Date(until).toISOString(),
    }));
  }

  /** How it stands with the browser that has this key. */
  mine(key: string | null): MyAsk | null {
    const [, id = "", secret = ""] = readKey(key ?? "") ?? [];
    const ask = this.asks.find((a) => a.id === id);
    if (!ask || !timingSafeEqual(ask.hash, hash(secret))) return null;
    keepLength(ask, Date.now());
    const state = ask.state === "open" && ask.until <= Date.now() ? "over" : ask.state;
    return { id, state, until: new Date(ask.until).toISOString(), ...(state === "open" && { number: ask.number }) };
  }

  /** What the human tapped on another device. Another number, or none, ends it. Null when it is over already. */
  answer(id: string, number: number | null): { device: KnownDevice | null } | null {
    const ask = this.open().find((a) => a.id === id);
    if (!ask) return null;
    this.changes++;
    if (number !== ask.number) {
      ask.state = "no";
      // Another number can be a slip of the finger
      if (number === null) this.saidNo(computerOf(ask.place));
      return { device: null };
    }
    ask.state = "yes";
    this.tries.forget(computerOf(ask.place));
    this.noes.delete(computerOf(ask.place));
    return { device: this.devices.addBrowser({ ...ask, since: "confirmed" }) };
  }

  /** The browser no longer wants it. */
  drop(key: string | null): void {
    const mine = this.mine(key);
    const ask = this.asks.find((a) => a.id === mine?.id);
    if (ask?.state !== "open") return;
    ask.state = "stopped";
    this.changes++;
  }
}

/** Keeps what somebody can set off again and again from buzzing the phone each time. The card is on the board all the same. */
export class Buzzes {
  private sent: Array<{ from: string; since: number; until: number }> = [];

  /** How many there are in an hour, from one of them and from all together. */
  constructor(
    private each: number,
    private all: number
  ) {}

  /** Whether the phone may buzz for this one now. It then counts. */
  may(from: string): boolean {
    const now = Date.now();
    for (const it of this.sent) keepLength(it, now);
    this.sent = this.sent.filter((it) => it.until > now);
    if (this.sent.length >= this.all || this.sent.filter((it) => it.from === from).length >= this.each) return false;
    this.sent.push({ from, since: now, until: now + 60 * MINUTE });
    return true;
  }
}

/** A key for a browser that needs no confirming. */
export function letIn(devices: Devices, name: string, place: Place, since: "first" | "computer"): { key: string; device: KnownDevice } {
  const { id, key, hash } = newKey();
  return { key, device: devices.addBrowser({ id, hash, name, place, since }) };
}
