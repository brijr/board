/**
 * What Apple wants, for Board on a computer and for the service in relay/, which send the same. Neither
 * has more here than the web standards, because the service doesn't run on Bun.
 */

/** What Apple accepts for one notification. */
export const MAX_PAYLOAD = 4096;
/** How long Apple keeps one for a phone that is off. */
export const TTL_SECONDS = 4 * 3600;
/** What came in during quiet hours is told once, so also to a phone that is turned on late. */
export const SUMMARY_TTL_SECONDS = 12 * 3600;
/** Apple refuses a signature older than an hour, and too many new ones. */
export const SIGNATURE_MS = 45 * 60_000;

export interface AppleKey {
  /** What is in the .p8 file. */
  key: string;
  keyId: string;
  team: string;
}

const utf8 = new TextEncoder();
const ecdsa = { name: "ECDSA", namedCurve: "P-256" };

export const bytes = (base64: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(base64.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export const base64 = (data: ArrayBuffer | Uint8Array): string =>
  btoa(Array.from(new Uint8Array(data as ArrayBuffer), (b) => String.fromCharCode(b)).join(""));

export const base64url = (data: ArrayBuffer | Uint8Array): string =>
  base64(data).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");

/** A signed statement, as both Apple and the browsers' push services ask for. */
export async function signedToken(privateKey: CryptoKey, header: object, claims: object): Promise<string> {
  const unsigned = [header, claims].map((part) => base64url(utf8.encode(JSON.stringify(part)))).join(".");
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, utf8.encode(unsigned));
  return `${unsigned}.${base64url(signature)}`;
}

/** Says to Apple who is sending. */
export async function appleSignature({ key, keyId, team }: AppleKey): Promise<string> {
  const der = bytes(key.replace(/-----[^-]+-----|\s/g, ""));
  const privateKey = await crypto.subtle.importKey("pkcs8", der, ecdsa, false, ["sign"]);
  return signedToken(privateKey, { alg: "ES256", kid: keyId }, { iss: team, iat: Math.floor(Date.now() / 1000) });
}

export interface AppleMessage {
  /** The app's bundle ID. */
  topic: string;
  /** Wakes the app and shows nothing. Apple lets only a few of these through in an hour. */
  quiet?: boolean;
  /** A later one with the same name takes the place of this one. */
  name?: string;
  /** How many seconds Apple keeps it for a phone that is off. Zero is to try once. */
  ttl?: number;
}

export const appleHeaders = ({ topic, quiet, name, ttl = TTL_SECONDS }: AppleMessage): Record<string, string> => ({
  "apns-topic": topic,
  "apns-push-type": quiet ? "background" : "alert",
  "apns-priority": quiet ? "5" : "10",
  "apns-expiration": String(ttl && Math.floor(Date.now() / 1000) + ttl),
  ...(name && { "apns-collapse-id": name }),
});

/** All that Apple can read: that Board has a question. `sealed` only opens on the phone, which shows that instead. */
export const applePayload = (sealed: string, quiet = false): string =>
  JSON.stringify({
    aps: quiet
      ? { "content-available": 1 }
      : {
          alert: { title: "Board", body: "Has a question for you." },
          sound: "default",
          "mutable-content": 1,
          // Gives the app a moment to send what still waits
          "content-available": 1,
        },
    sealed,
  });

export const fits = (payload: string): boolean => utf8.encode(payload).length <= MAX_PAYLOAD;
