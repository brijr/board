import type { Objects, RateLimit } from "cloudflare:workers";
import type { Phone } from "./phone";
import type { Signer } from "./signer";

/** What is set where this runs. The first five are secrets, see README.md. */
export interface Env {
  /** What is in the .p8 file from Apple, for this one app. */
  APNS_KEY: string;
  APNS_KEY_ID: string;
  APNS_TEAM: string;
  /** The only app this sends to, by its bundle ID. */
  APNS_TOPIC: string;
  /** 32 random bytes in base64. Another one ends every pass there is. */
  PASS_KEY: string;
  /** Another place than Apple's own, for tests. */
  APNS_SERVER?: string;

  PHONES: Objects<Pick<Phone, "take" | "holds" | "withdraw">>;
  SIGNER: Objects<Pick<Signer, "signature">>;
  /** What one network may ask in a minute, in one of Cloudflare's places. */
  SENDERS: RateLimit;
  /** How many new passes one network gets in a minute. */
  NEW_PHONES: RateLimit;
  /** And how many everybody together. */
  ALL_NEW_PHONES: RateLimit;
}
