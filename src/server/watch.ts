/**
 * What is done in the human's name, and how much of it comes from their own devices. Board counts that by itself, and
 * says so on the board once they confirmed a browser. It turns the rest away only when somebody picks that.
 */
import type { Database } from "bun:sqlite";
import { type Act, type Check, CHECKS, type Counted } from "../shared/devices";
import type { Devices } from "./devices";

const KEEP_DAYS = 30;
/** What the page and the command line look back on. */
export const COUNTED_DAYS = 7;
const CHECK = "check";
const SINCE = "check-since";
/** What it was when the human was last told. */
const SAID = "check-said";

const dayOf = (at: number) => new Date(at).toLocaleDateString("sv-SE");
const daysAgo = (days: number) => dayOf(Date.now() - days * 24 * 3_600_000);

export class Watch {
  constructor(
    private db: Database,
    private devices: Devices
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS device_counts (
        day TEXT NOT NULL,
        act TEXT NOT NULL,
        -- Empty for what is from none of them
        device TEXT NOT NULL,
        -- "Safari on studio", and never what was in it
        sender TEXT NOT NULL,
        n INTEGER NOT NULL,
        PRIMARY KEY (day, act, device, sender)
      );
    `);
  }

  /** Read each time, since the command line can change it too. */
  get check(): Check {
    return CHECKS.find((c) => c === this.devices.setting(CHECK)) ?? "count";
  }

  set(check: Check): void {
    if (check !== "count" && !this.marks) this.devices.set(SINCE, new Date().toISOString());
    this.devices.set(CHECK, check);
  }

  /** The human confirmed a browser, so Board can tell theirs from the rest now. What they picked before stays. */
  begin(): void {
    if (this.devices.setting(CHECK) === null) this.set("watch");
  }

  /** Whether the board and agents are told about what isn't from a device of the human's. */
  get marks(): boolean {
    return this.check !== "count";
  }

  /** From when on it is said, or null while it isn't. What was there before can be from a browser that is theirs too. */
  get marksSince(): string | null {
    return this.marks ? (this.devices.setting(SINCE) ?? "") : null;
  }

  /** Whether that is turned away. */
  get refuses(): boolean {
    return this.check === "on";
  }

  /** Whether it was switched off since the last look, here or on the command line. */
  wasSwitchedOff(): boolean {
    const [now, said] = [this.check, this.devices.setting(SAID) ?? "count"];
    if (now !== said) this.devices.set(SAID, now === "count" ? null : now);
    return said === "on" && now !== "on";
  }

  /** Never in the way of what it counts. */
  count(act: Act, device: string, sender: string): void {
    try {
      const { changes } = this.db
        .query(`UPDATE device_counts SET n = n + 1 WHERE day = ? AND act = ? AND device = ? AND sender = ?`)
        .run(dayOf(Date.now()), act, device, sender);
      if (changes > 0) return;
      this.db.query(`INSERT INTO device_counts (day, act, device, sender, n) VALUES (?, ?, ?, ?, 1)`).run(dayOf(Date.now()), act, device, sender);
      this.db.query(`DELETE FROM device_counts WHERE day < ?`).run(daysAgo(KEEP_DAYS));
    } catch (err) {
      console.error("Could not count this:", err);
    }
  }

  /** By what was done and by who sent it, the most first. */
  counted(days = COUNTED_DAYS): Counted[] {
    return this.db
      .query(
        `SELECT act, sender, device != '' AS yours, sum(n) AS n FROM device_counts WHERE day > ?
         GROUP BY act, sender, yours ORDER BY n DESC, act, sender`
      )
      .all(daysAgo(days))
      .map((row) => ({ ...(row as Counted), yours: Boolean((row as Counted).yours) }));
  }
}
