import { DurableObject } from "cloudflare:workers";
import { PASS_MS } from "./pass";

const HOUR = 3600_000;
/** What a phone can get at once. A board with 100 questions a day sends it about 200 in that day. */
export const AT_ONCE = 200;
/** And how much of that comes back in an hour. */
export const AN_HOUR = 25;

interface Allowance {
  left: number;
  at: number;
}

/**
 * All that is kept about one phone, under its fingerprint: how much it may still get, until that is all of
 * it again, and which passes were taken back, until those would have run out by themselves.
 */
export class Phone extends DurableObject {
  /** Counts one notification, if this pass may still send it. */
  async take(madeAt: number): Promise<"yes" | "withdrawn" | "too many"> {
    if (!(await this.holds(madeAt))) return "withdrawn";
    const now = Date.now();
    const left = refilled(await this.ctx.storage.get<Allowance>("allowance"), now);
    if (left < 1) return "too many";
    await this.ctx.storage.put("allowance", { left: left - 1, at: now });
    await this.wakeBy(now + (AT_ONCE / AN_HOUR) * HOUR);
    return "yes";
  }

  /** Whether a pass from then is still good. */
  async holds(madeAt: number): Promise<boolean> {
    return madeAt > ((await this.ctx.storage.get<number>("withdrawn")) ?? 0);
  }

  /** Ends that pass and all before it. One made since stays, so a phone can move to another board. */
  async withdraw(madeAt: number): Promise<void> {
    if (madeAt + PASS_MS <= Date.now() || !(await this.holds(madeAt))) return;
    await this.ctx.storage.put("withdrawn", madeAt);
    await this.wakeBy(madeAt + PASS_MS);
  }

  /** Throws away what says nothing any more. */
  async alarm(): Promise<void> {
    const { storage } = this.ctx;
    const now = Date.now();
    const next: number[] = [];
    const allowance = await storage.get<Allowance>("allowance");
    if (allowance) {
      const missing = AT_ONCE - refilled(allowance, now);
      if (missing > 0) next.push(now + (missing / AN_HOUR) * HOUR);
      else await storage.delete("allowance");
    }
    const withdrawn = await storage.get<number>("withdrawn");
    if (withdrawn !== undefined) {
      if (withdrawn + PASS_MS > now) next.push(withdrawn + PASS_MS);
      else await storage.delete("withdrawn");
    }
    if (next.length > 0) await storage.setAlarm(Math.min(...next));
    else await storage.deleteAll();
  }

  private async wakeBy(at: number): Promise<void> {
    const set = await this.ctx.storage.getAlarm();
    if (set === null || set > at) await this.ctx.storage.setAlarm(at);
  }
}

const refilled = (was: Allowance | undefined, now: number): number =>
  was ? Math.min(AT_ONCE, was.left + ((now - was.at) / HOUR) * AN_HOUR) : AT_ONCE;
