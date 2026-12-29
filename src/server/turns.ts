/** Lets only so many do something at a time. A few more wait for their turn, and whoever comes after those is told so. */
export class Turns {
  private taken = 0;
  private waiting: Array<() => void> = [];

  constructor(private atOnce: number, private mayWait: number) {}

  /** Null when too many wait already, or whoever asked has gone meanwhile. */
  async take<T>(work: () => Promise<T>, gone?: AbortSignal): Promise<T | null> {
    if (gone?.aborted || !(await this.turn(gone))) return null;
    try {
      const done = gone?.aborted ? null : await work();
      return gone?.aborted ? null : done;
    } finally {
      // Whoever is next gets this place, so nobody who comes just now can take it as well
      const next = this.waiting.shift();
      if (next) next();
      else this.taken--;
    }
  }

  private turn(gone?: AbortSignal): boolean | Promise<boolean> {
    if (this.taken < this.atOnce) {
      this.taken++;
      return true;
    }
    if (this.waiting.length >= this.mayWait) return false;
    return new Promise((got) => {
      const mine = () => got(true);
      this.waiting.push(mine);
      gone?.addEventListener("abort", () => {
        this.waiting = this.waiting.filter((one) => one !== mine);
        got(false);
      }, { once: true });
    });
  }
}
