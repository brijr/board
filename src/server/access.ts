/**
 * Who may use the board from a network where being there isn't enough. A key is random and is shown
 * once; only its hash is kept. In a file of its own, so no backup of the board has it, and putting an
 * old one back doesn't let in somebody you have removed.
 */
import { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { AccessEntry, AccessKind } from "../shared/access";

const MINUTE = 60_000;
/** How long a code to sign in with works. */
export const CODE_MINUTES = 10;
const MAX_CODES = 5;

/** No letters that look like a digit or like each other. 32 of them, so five random bits pick one. */
const LETTERS = "0123456789abcdefghjkmnpqrstvwxyz";
const random = (length: number) => Array.from(randomBytes(length), (byte) => LETTERS[byte & 31]).join("");
const hash = (secret: string) => createHash("sha256").update(secret).digest();
const NOBODY = hash("");

/** Someone who came in with a key. */
export interface Who {
  id: string;
  kind: AccessKind;
  name: string;
}

/** As typed, with or without the dash, in capitals or not. */
const readCode = (typed: string) => typed.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/o/g, "0").replace(/[il]/g, "1");

export class Access {
  private db: Database;
  /** When each key's last use was written down, which is enough once a minute. */
  private noted = new Map<string, number>();

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file, { create: true });
    if (file !== ":memory:") chmodSync(file, 0o600);
    // The server and the command line both write to it
    this.db.exec("PRAGMA busy_timeout = 3000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS keys (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        hash BLOB NOT NULL,
        created_at TEXT NOT NULL,
        used_at TEXT,
        used_from TEXT
      );
      CREATE TABLE IF NOT EXISTS codes (hash BLOB PRIMARY KEY, until INTEGER NOT NULL);
      -- Which key a machine joined with, so no other key can pass for it
      CREATE TABLE IF NOT EXISTS machines (host TEXT PRIMARY KEY COLLATE NOCASE, key_id TEXT NOT NULL);
    `);
  }

  /** Makes a key. This is the only time it can be read. */
  add(kind: AccessKind, name: string): { id: string; key: string } {
    const id = random(8);
    const secret = random(32);
    this.db
      .query(`INSERT INTO keys (id, kind, name, hash, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(id, kind, name.replace(/\s+/g, " ").trim().slice(0, 60) || kind, hash(secret), new Date().toISOString());
    return { id, key: `board_${id}_${secret}` };
  }

  /** Whose key this is, or null. Takes as long for a wrong one as for one nobody has. */
  check(key: string | null | undefined): Who | null {
    const [, id = "", secret = ""] = /^board_([a-z0-9]{8})_([a-z0-9]{32})$/.exec(key ?? "") ?? [];
    const row = this.db.query(`SELECT id, kind, name, hash FROM keys WHERE id = ?`).get(id) as (Who & { hash: Uint8Array }) | null;
    const right = timingSafeEqual(hash(secret), row?.hash ?? NOBODY);
    return row && right ? { id: row.id, kind: row.kind, name: row.name } : null;
  }

  isLive(id: string): boolean {
    return this.db.query(`SELECT 1 FROM keys WHERE id = ?`).get(id) !== null;
  }

  /** Says true when it wrote it down, so at most once a minute. */
  used(id: string, from: string): boolean {
    const now = Date.now();
    if (now - (this.noted.get(id) ?? 0) < MINUTE) return false;
    this.noted.set(id, now);
    this.db.query(`UPDATE keys SET used_at = ?, used_from = ? WHERE id = ?`).run(new Date(now).toISOString(), from, id);
    return true;
  }

  /** The ones used last first. */
  list(): AccessEntry[] {
    return this.db
      .query(
        `SELECT id, kind, name, created_at AS createdAt, used_at AS usedAt, used_from AS usedFrom
         FROM keys ORDER BY coalesce(used_at, created_at) DESC, rowid DESC`
      )
      .all() as AccessEntry[];
  }

  remove(id: string): boolean {
    this.noted.delete(id);
    return this.db.query(`DELETE FROM keys WHERE id = ?`).run(id).changes > 0;
  }

  /** A code that lets one phone or browser in, once. */
  invite(): { code: string; until: string } {
    const now = Date.now();
    this.db.query(`DELETE FROM codes WHERE until < ?`).run(now);
    this.db.query(`DELETE FROM codes WHERE rowid NOT IN (SELECT rowid FROM codes ORDER BY until DESC LIMIT ?)`).run(MAX_CODES - 1);
    const code = random(8);
    const until = now + CODE_MINUTES * MINUTE;
    this.db.query(`INSERT INTO codes (hash, until) VALUES (?, ?)`).run(hash(code), until);
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`.toUpperCase(), until: new Date(until).toISOString() };
  }

  /** Trades a code for a key of one's own. */
  redeem(typed: string, name: string): { id: string; key: string } | null {
    const guess = hash(readCode(typed));
    const open = this.db.query(`SELECT hash FROM codes WHERE until >= ?`).all(Date.now()) as { hash: Uint8Array }[];
    const match = open.filter((row) => timingSafeEqual(row.hash, guess))[0];
    // Whoever deletes it has it, so two at once can't both get in
    if (!match || this.db.query(`DELETE FROM codes WHERE hash = ?`).run(match.hash).changes === 0) return null;
    return this.add("person", name);
  }

  /** The key that `host` joined with, while it still works. */
  keyOf(host: string): string | null {
    const row = this.db.query(`SELECT key_id FROM machines JOIN keys ON keys.id = key_id WHERE host = ?`).get(host);
    return (row as { key_id: string } | null)?.key_id ?? null;
  }

  joined(host: string, id: string): void {
    this.db.query(`INSERT INTO machines (host, key_id) VALUES (?1, ?2) ON CONFLICT (host) DO UPDATE SET key_id = ?2`).run(host, id);
  }

  /** Machines whose key has been removed, each named once. */
  takeGone(): string[] {
    const rows = this.db.query(`DELETE FROM machines WHERE key_id NOT IN (SELECT id FROM keys) RETURNING host`).all();
    return (rows as { host: string }[]).map((row) => row.host);
  }

  close(): void {
    this.db.close();
  }
}

/** Slows down whoever keeps getting it wrong, one address at a time. */
export class Guesses {
  private wrong = new Map<string, { count: number; until: number; at: number }>();

  constructor(
    private free = 5,
    private most = 10_000,
    private now: () => number = Date.now
  ) {}

  /** Seconds until this address may try again, or 0. */
  wait(from: string): number {
    const known = this.wrong.get(this.whose(from));
    return known ? Math.max(0, Math.ceil((known.until - this.now()) / 1000)) : 0;
  }

  /** The first few are free, then 5 seconds, 10, 20 and so on up to 15 minutes. An hour without one clears it. */
  missed(from: string): void {
    const who = this.whose(from);
    const now = this.now();
    const known = this.wrong.get(who);
    const count = known && now - known.at < 60 * MINUTE ? known.count + 1 : 1;
    const until = count <= this.free ? 0 : now + Math.min(15 * MINUTE, 5000 * 2 ** Math.min(count - this.free - 1, 20));
    this.wrong.delete(who);
    this.wrong.set(who, { count, until, at: now });
    // The oldest goes, or it could be made to fill the memory
    if (this.wrong.size > this.most) this.wrong.delete(this.wrong.keys().next().value!);
  }

  forget(from: string): void {
    this.wrong.delete(this.whose(from));
  }

  /** One computer can have as many IPv6 addresses as it likes, but they start the same. */
  private whose(from: string): string {
    if (!from.includes(":")) return from;
    const [start = [], end = []] = from.split("::").map((part) => part.split(":").filter(Boolean));
    const zeros = Array<string>(Math.max(0, 8 - start.length - end.length)).fill("0");
    return [...start, ...zeros, ...end].slice(0, 4).join(":");
  }
}
