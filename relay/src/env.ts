import type { Objects, RateLimit } from "cloudflare:workers";
import type { Phone } from "./phone";
import type { Signer } from "./signer";

/** What is set where this runs. The first six are secrets, see README.md. */
export interface Env {
  /** What is in the .p8 file from Apple, for this one app. */
  APNS_KEY: string;
  APNS_KEY_ID: string;
  APNS_TEAM: string;
  /** The only app this sends to, by its bundle ID. */
  APNS_TOPIC: string;
  /** 32 random bytes in base64. Another one ends every pass there is. */
  PASS_KEY: string;
  /**
   * Where Apple takes notifications. No secret, but kept with them: `wrangler dev` has none of those, so a try
   * on somebody's computer only reaches Apple when they say so.
   */
  APNS_SERVER: string;

  PHONES: Objects<Pick<Phone, "take" | "holds" | "withdraw">>;
  SIGNER: Objects<Pick<Signer, "signature">>;
  /** What one network may ask in a minute, in one of Cloudflare's places. */
  SENDERS: RateLimit;
  /** How many new passes one home or server gets in a minute. */
  NEW_PHONES: RateLimit;
  /** All that start like it, which one server can have. */
  NEW_PHONES_BLOCK: RateLimit;
  /** And a whole provider, so none of them can use up what is there for everybody. */
  NEW_PHONES_PROVIDER: RateLimit;
  /** And how many everybody together. */
  ALL_NEW_PHONES: RateLimit;
  /** What may be asked about one phone, before anything is looked up for it. */
  ONE_PHONE: RateLimit;
}
