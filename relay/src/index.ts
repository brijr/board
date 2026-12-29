/**
 * Passes notifications from people's boards on to Apple, for the copy of the iPhone app that TestFlight
 * has. Only the key of whoever signed an app can send to it, and that key is here. What this can see,
 * what it keeps and for how long is in README.md. It writes no logs, and must not start to.
 */
import { applePayload, bytes, fits, SUMMARY_TTL_SECONDS, TTL_SECONDS } from "../../src/shared/apple";
import { toApple } from "./apple";
import type { Env } from "./env";
import { fingerprint, makePass, PASS_MS, readPass, RENEW_MS } from "./pass";

export { Phone } from "./phone";
export { Signer } from "./signer";

const MAX_BODY = 8 * 1024;
const PHONE = /^(?:[0-9a-f]{2}){32,100}$/;
const NAME = /^[\w-]{1,64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const ABOUT = `This passes notifications from people's Boards on to Apple, for the Board app on iPhone.
It never sees what they say: they are scrambled on the way in, and only the phone can read them.
What it sees and keeps, and all of its code: https://github.com/brijr/board/tree/main/relay
`;

const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const say = (status: number, body: object, more: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...headers, ...more } });
/** `from` says whose word it is, Apple's or ours. */
const refuse = (status: number, reason: string, from: "apple" | "relay" = "relay") => say(status, { reason, from });
const tooMany = (reason: string, seconds: number) =>
  say(429, { reason, from: "relay" }, { "retry-after": String(seconds) });

/**
 * Who may be behind an address, from one home or server to a whole provider. With IPv6 each home has more
 * addresses than anybody could count, which all start the same, and one server can have thousands of homes'.
 */
export function networks(ip: string): [home: string, block: string, provider: string] {
  if (!ip.includes(":")) {
    const parts = ip.split(".");
    return [ip, parts.slice(0, 3).join("."), parts.slice(0, 2).join(".")];
  }
  const [start = "", end] = ip.split("::");
  const first = start ? start.split(":") : [];
  const last = end ? end.split(":") : [];
  const zeros = end === undefined ? [] : Array<string>(Math.max(0, 8 - first.length - last.length)).fill("0");
  const all = [...first, ...zeros, ...last];
  return [all.slice(0, 4).join(":"), all.slice(0, 3).join(":"), all.slice(0, 2).join(":")];
}

/** Null when it is too long, or no JSON object. */
async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  let text = "";
  let size = 0;
  const utf8 = new TextDecoder();
  if (!req.body) return null;
  for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    text += utf8.decode(chunk, { stream: true });
  }
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The shape of something scrambled for a phone (RFC 8188, as RFC 8291 has it), which nobody could read. */
function isSealed(text: unknown): text is string {
  if (typeof text !== "string" || text.length % 4 !== 0 || !BASE64.test(text)) return false;
  const data = bytes(text);
  // A salt, the size of a record, and a public key with its length in front
  return data.length > 86 + 16 && data[20] === 65 && data[21] === 4;
}

/** What is kept about a phone, or null when it is asked for so often that only somebody hostile can be behind it. */
async function keptOf(env: Env, phone: string) {
  const key = await fingerprint(env.PASS_KEY, phone);
  return (await env.ONE_PHONE.limit({ key })).success ? env.PHONES.getByName(key) : null;
}

/** A board sends something to the phone that gave it this pass. */
async function send(req: Request, env: Env): Promise<Response> {
  const pass = await readPass(env.PASS_KEY, req.headers.get("authorization")?.replace(/^Bearer /i, ""));
  if (!pass) return refuse(410, "UnknownPass");
  if (pass.at + PASS_MS <= Date.now()) return refuse(410, "PassRanOut");

  const { sealed, quiet, name, long } = (await readBody(req)) ?? {};
  if (!isSealed(sealed) || (quiet !== undefined && typeof quiet !== "boolean")) return refuse(400, "BadMessage");
  if (long !== undefined && typeof long !== "boolean") return refuse(400, "BadMessage");
  if (name !== undefined && (typeof name !== "string" || !NAME.test(name))) return refuse(400, "BadMessage");
  const payload = applePayload(sealed, quiet);
  if (!fits(payload)) return refuse(413, "TooLong");

  const kept = await keptOf(env, pass.phone);
  if (!kept) return tooMany("TooManyForThisPhone", 60);
  const may = await kept.take(pass.at);
  if (may === "withdrawn") return refuse(410, "PassWithdrawn");
  if (may === "too many") return tooMany("TooManyForThisPhone", 300);
  const heard = await toApple(env, pass.phone, { quiet, name, ttl: long ? SUMMARY_TTL_SECONDS : TTL_SECONDS }, payload);
  return heard.status === 200 ? say(200, { ok: true }) : refuse(heard.status, heard.reason, "apple");
}

/** The app gets a pass to hand to its board, or the one it has again. */
async function pass(req: Request, env: Env, [home, block, provider]: ReturnType<typeof networks>): Promise<Response> {
  const { token, topic, pass: had } = (await readBody(req)) ?? {};
  if (typeof token !== "string" || !PHONE.test(token)) return refuse(400, "BadPhone");
  if (topic !== env.APNS_TOPIC) return refuse(403, "NotThisApp");

  const old = had === undefined ? null : await readPass(env.PASS_KEY, had);
  if (old?.phone === token && old.at + RENEW_MS > Date.now()) {
    const kept = await keptOf(env, token);
    if (!kept) return tooMany("TooManyForThisPhone", 60);
    if (await kept.holds(old.at)) return say(200, { pass: had });
  }

  // The narrowest first, so what is refused there takes nothing from its neighbours. The last one is everybody's
  for (const [limit, key] of [
    [env.NEW_PHONES, home],
    [env.NEW_PHONES_BLOCK, block],
    [env.NEW_PHONES_PROVIDER, provider],
    [env.ALL_NEW_PHONES, "all"],
  ] as const) {
    if (!(await limit.limit({ key })).success) return tooMany("TooManyNewPhones", 60);
  }
  // Only Apple knows whether that is a phone with this app. It shows nothing there
  const heard = await toApple(env, token, { quiet: true, ttl: 0 }, `{"aps":{"content-available":1}}`);
  if (heard.status !== 200) return refuse(heard.status, heard.reason, "apple");
  return say(201, { pass: await makePass(env.PASS_KEY, { phone: token, at: Date.now() }) });
}

/** The phone takes back a pass. A board can't, and neither can somebody who found one. */
async function withdraw(req: Request, env: Env): Promise<Response> {
  const { token, pass: text } = (await readBody(req)) ?? {};
  const pass = await readPass(env.PASS_KEY, text);
  if (pass && pass.phone !== token) return refuse(403, "NotYourPass");
  if (!pass) return say(200, { ok: true });
  const kept = await keptOf(env, pass.phone);
  if (!kept) return tooMany("TooManyForThisPhone", 60);
  await kept.withdraw(pass.at);
  return say(200, { ok: true });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname, protocol, hostname } = new URL(req.url);
    if (protocol !== "https:" && hostname !== "127.0.0.1") return refuse(403, "UseHttps");
    if (req.method === "GET" && pathname === "/") return new Response(ABOUT, { headers });
    try {
      const from = networks(req.headers.get("cf-connecting-ip") ?? "");
      if (!(await env.SENDERS.limit({ key: from[0] })).success) return tooMany("TooManyFromHere", 60);
      switch (`${req.method} ${pathname}`) {
        case "POST /v1/send":
          return await send(req, env);
        case "POST /v1/pass":
          return await pass(req, env, from);
        case "DELETE /v1/pass":
          return await withdraw(req, env);
      }
      return refuse(404, "NotFound");
    } catch (err) {
      // Its name and no more: the rest could have something of a request in it
      console.error(err instanceof Error ? err.name : "Error");
      return refuse(503, "NotWorking");
    }
  },
};
