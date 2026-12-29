/**
 * What a phone hands to its board, so that board can send to it and nobody else can. In it is what Apple
 * calls the phone, scrambled with a key that only this service has. So there is no list of phones here.
 */
import { base64url, bytes } from "../../src/shared/apple";

const DAY = 24 * 3600_000;
/** After this it no longer works. */
export const PASS_MS = 180 * DAY;
/** After this the app gets a new one when it asks. */
export const RENEW_MS = 30 * DAY;

export interface Pass {
  /** What Apple calls the phone, in hex. */
  phone: string;
  /** When it was made. */
  at: number;
}

/** Goes in front, and changes when the rest of it does. */
const VERSION = new Uint8Array([1]);
const NONCE = 12;
const TIME = 8;
const utf8 = new TextEncoder();

interface Keys {
  pass: CryptoKey;
  phone: CryptoKey;
}
let made: { from: string; keys: Promise<Keys> } | undefined;

/** Two keys from the one secret, so what one of them says is no use against the other. */
function keysFrom(secret: string): Promise<Keys> {
  if (made?.from === secret) return made.keys;
  const make = async (): Promise<Keys> => {
    const raw = bytes(secret);
    if (raw.length < 32) throw new Error("PASS_KEY is too short");
    const root = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
    const derive = (info: string, to: object, uses: KeyUsage[]) => {
      const how = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8.encode(info) };
      return crypto.subtle.deriveKey(how, root, to as AesKeyGenParams, false, uses);
    };
    return {
      pass: await derive("board pass", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]),
      phone: await derive("board phone", { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign"]),
    };
  };
  made = { from: secret, keys: make() };
  return made.keys;
}

export async function makePass(secret: string, { phone, at }: Pass): Promise<string> {
  const { pass } = await keysFrom(secret);
  const name = Uint8Array.from(phone.match(/../g)!, (two) => parseInt(two, 16));
  const plain = new Uint8Array(TIME + name.length);
  new DataView(plain.buffer).setFloat64(0, at);
  plain.set(name, TIME);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
  const how = { name: "AES-GCM", iv: nonce, additionalData: VERSION };
  const sealed = new Uint8Array(await crypto.subtle.encrypt(how, pass, plain));
  const all = new Uint8Array(1 + NONCE + sealed.length);
  all.set(VERSION);
  all.set(nonce, 1);
  all.set(sealed, 1 + NONCE);
  return base64url(all);
}

/** Null for anything that wasn't made here, with the key there is now. */
export async function readPass(secret: string, text: unknown): Promise<Pass | null> {
  const { pass } = await keysFrom(secret);
  if (typeof text !== "string" || !/^[\w-]{40,400}$/.test(text)) return null;
  try {
    const all = bytes(text);
    if (all[0] !== VERSION[0]) return null;
    const how = { name: "AES-GCM", iv: all.slice(1, 1 + NONCE), additionalData: VERSION };
    const plain = new Uint8Array(await crypto.subtle.decrypt(how, pass, all.slice(1 + NONCE)));
    const phone = Array.from(plain.slice(TIME), (b) => b.toString(16).padStart(2, "0")).join("");
    return { phone, at: new DataView(plain.buffer).getFloat64(0) };
  } catch {
    return null;
  }
}

/** What is kept about a phone is kept under this, which leads back to it for nobody without the secret. */
export async function fingerprint(secret: string, phone: string): Promise<string> {
  const { phone: key } = await keysFrom(secret);
  return base64url(await crypto.subtle.sign("HMAC", key, utf8.encode(phone)));
}
