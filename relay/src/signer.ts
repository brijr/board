import { DurableObject } from "cloudflare:workers";
import { type AppleKey, appleSignature, base64url, SIGNATURE_MS } from "../../src/shared/apple";
import type { Env } from "./env";

export interface Signature {
  text: string;
  /** From then on there is another one. */
  until: number;
  /** Which key it was made with. */
  by: string;
}

/**
 * There is one of these. Apple turns down a sender whose signature changes more than once in 20 minutes,
 * and this service runs in many places at the same time, which all use the one from here.
 */
export class Signer extends DurableObject<Env> {
  private making: Promise<Signature> | null = null;

  signature(): Promise<Signature> {
    return (this.making ??= this.current().finally(() => (this.making = null)));
  }

  private async current(): Promise<Signature> {
    const key: AppleKey = { key: this.env.APNS_KEY, keyId: this.env.APNS_KEY_ID, team: this.env.APNS_TEAM };
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(Object.values(key).join("\n")));
    const by = base64url(digest);
    const kept = await this.ctx.storage.get<Signature>("signature");
    if (kept && kept.by === by && kept.until > Date.now()) return kept;
    const made = { text: await appleSignature(key), until: Date.now() + SIGNATURE_MS, by };
    await this.ctx.storage.put("signature", made);
    return made;
  }
}
