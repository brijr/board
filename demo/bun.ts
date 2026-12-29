/** The few things that Board's server asks of Bun itself, where there is no Bun. Import this before the server. */
import { createHash } from "node:crypto";

(globalThis as { Bun?: unknown }).Bun ??= {
  CryptoHasher: class {
    private hash;
    constructor(kind: string) {
      this.hash = createHash(kind);
    }
    update(data: string | Uint8Array) {
      this.hash.update(data);
      return this;
    }
    digest(as: "hex" | "base64url") {
      return this.hash.digest(as);
    }
  },
  // For which files two agents both change. The made-up ones keep out of each other's way
  Glob: class {
    match = () => false;
  },
  sleep: (ms: number) => new Promise((done) => setTimeout(done, ms)),
  // There are no other programs to start
  which: () => null,
  spawn: () => {
    throw new Error("Nothing can be started from the demo.");
  },
};
