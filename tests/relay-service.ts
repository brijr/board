import { mock } from "bun:test";
import type { Storage } from "cloudflare:workers";
import sealed from "../ios/Tests/sealed.json";
import type { Env } from "../relay/src/env";
import { encryptPush } from "../src/server/push";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown
    ) {}
  },
}));
// Only once there is something by that name
export const { default: worker, networks, Phone, Signer } = await import("../relay/src/index");

/** What Cloudflare keeps for one object. */
class Kept implements Storage {
  values = new Map<string, unknown>();
  alarm: number | null = null;
  written = 0;
  async get<T>(key: string) {
    return structuredClone(this.values.get(key)) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.written++;
    this.values.set(key, structuredClone(value));
  }
  async delete(key: string) {
    return this.values.delete(key);
  }
  async deleteAll() {
    this.values.clear();
  }
  getAlarm = async () => this.alarm;
  setAlarm = async (at: number) => void (this.alarm = at);
}

type Kind<T> = new (ctx: { storage: Storage }, env: Env) => T;
/** Each call finds an object that was just woken, as after a while without one. */
function objects<T extends object>(kind: Kind<T>, env: () => Env) {
  const kept = new Map<string, Kept>();
  const getByName = (name: string) => {
    if (!kept.has(name)) kept.set(name, new Kept());
    return new kind({ storage: kept.get(name)! }, env());
  };
  return { kept, getByName };
}

/** So many in a minute. */
const limit = (most: number) => {
  let seen = new Map<string, number>();
  let minute = 0;
  return {
    most,
    async limit({ key }: { key: string }) {
      const now = Math.floor(Date.now() / 60_000);
      if (now !== minute) [seen, minute] = [new Map(), now];
      seen.set(key, (seen.get(key) ?? 0) + 1);
      return { success: seen.get(key)! <= this.most };
    },
  };
};

export interface SentToApple {
  path: string;
  headers: Record<string, string>;
  payload: { aps: Record<string, unknown>; sealed?: string };
}

export const TOPIC = "com.example.board";
export const TOKEN = "a1".repeat(32);
export const phoneKeys = { p256dh: sealed.phone.publicKey, auth: sealed.phone.auth };

/** What a board makes of a question for that phone. */
export const words = async (text = "Ship the secret plan?") =>
  Buffer.from(await encryptPush(JSON.stringify({ title: "shop", body: text }), phoneKeys)).toString("base64");

/** The service as it runs at Cloudflare, with a key that nobody has and a stand-in for Apple. */
export async function startRelay(answer: (sent: SentToApple) => [number, string?] | Promise<[number, string?]> = () => [200]) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  const sent: SentToApple[] = [];
  const apple = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const got = { path: new URL(req.url).pathname, headers: req.headers.toJSON(), payload: (await req.json()) as SentToApple["payload"] };
      sent.push(got);
      const [status, reason] = await answer(got);
      return reason ? Response.json({ reason }, { status }) : new Response(null, { status });
    },
  });
  const phones = objects(Phone, () => env);
  const signer = objects(Signer, () => env);
  const limits = { SENDERS: limit(300), NEW_PHONES: limit(10), NEW_PHONES_BLOCK: limit(20), NEW_PHONES_PROVIDER: limit(40), ALL_NEW_PHONES: limit(300), ONE_PHONE: limit(240) };
  const env: Env = {
    APNS_KEY: `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`,
    APNS_KEY_ID: "ABC123DEFG",
    APNS_TEAM: "TEAM123456",
    APNS_TOPIC: TOPIC,
    PASS_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
    APNS_SERVER: `http://127.0.0.1:${apple.port}`,
    PHONES: phones,
    SIGNER: signer,
    ...limits,
  };
  let hold: Promise<unknown> | null = null;
  let isDown = false;
  let asked = 0;
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      asked++;
      await hold;
      return isDown ? new Response("Bad gateway", { status: 502 }) : worker.fetch(req, env);
    },
  });
  const address = `http://127.0.0.1:${service.port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const init = { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
    const res = await worker.fetch(new Request(`https://push.example.com${path}`, init), env);
    return { status: res.status, headers: res.headers, body: (await res.json().catch(() => null)) as any };
  };
  return {
    address,
    env,
    sent,
    limits,
    publicKey: pair.publicKey,
    phones: phones.kept,
    signer: signer.kept,
    get asked() {
      return asked;
    },
    call,
    pass: (token: string, more: object = {}) => call("POST", "/v1/pass", { token, topic: TOPIC, ...more }),
    send: (pass: string, body: object) => call("POST", "/v1/send", body, { authorization: `Bearer ${pass}` }),
    /** What Cloudflare does by itself once the time has come. */
    async wake() {
      for (const [name, kept] of phones.kept) {
        while (kept.alarm !== null && kept.alarm <= Date.now()) {
          kept.alarm = null;
          await phones.getByName(name).alarm();
        }
      }
    },
    down: (is: boolean) => void (isDown = is),
    slow: (until: Promise<unknown> | null) => void (hold = until),
    stop() {
      apple.stop(true);
      service.stop(true);
    },
  };
}
