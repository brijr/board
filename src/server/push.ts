/**
 * Web Push, so a question reaches a phone while Board is closed. Implements
 * RFC 8291 (encryption) and RFC 8292 (VAPID) on WebCrypto; only the phone can
 * read a message, not the push service that carries it. The iPhone app gets the
 * same, scrambled the same way, from Apple: straight from here with a key of
 * your own, or else through Board's own service.
 */
import { alertAnswers, alertText, type AlertAnswers, type AlertText } from "../shared/alert";
import { type AppleKey, applePayload, fits, signedToken, SUMMARY_TTL_SECONDS, TTL_SECONDS } from "../shared/apple";
import { setting } from "../shared/home";
import type { NeedsYouItem } from "../shared/types";
import { ApplePush, PRODUCTION, refusesKey, SANDBOX } from "./apple";
import type { BoardDb, PushSubscriptionKeys } from "./db";
import type { Reach } from "./quiet";
import { Relay } from "./relay";

export interface PushOptions {
  /** Which push services to send to (default: the browsers' own). */
  allow?: (endpoint: URL) => boolean;
  /** Contact sent to push services, as a mailto: or https: URL. */
  contact?: string;
  /** Lets this board reach the iPhone app. */
  apple?: AppleKey;
  /** Apple's servers, for phones with a released app and for those with one straight from Xcode. */
  appleServers?: [string, string];
  /** The service that sends to the app from TestFlight, by its address. Left out, nothing goes there. */
  relay?: string;
  /** When to try that service again, after it was down or too slow. For a question the last one repeats. */
  againMs?: number[];
  /** How long to wait for more answers before the app is told that questions have closed. */
  tidyMs?: number;
}

export interface PushMessage {
  title: string;
  body: string;
  /** The card to open. */
  item?: string;
  /** How many questions wait, for the number on the app's icon. */
  count?: number;
}

/** What waits, short enough for a notification: how many, and the tag of each. */
export interface Waiting {
  count: number;
  open: string[];
}

/** One question as the iPhone app shows it, in a notification and on its widget. */
interface AppQuestion extends Omit<PushMessage, "count"> {
  tag: string;
  answers: AlertAnswers | null;
}

/** What the iPhone app gets. Without words it only brings the number and the notifications up to date. */
type AppMessage = Partial<AppQuestion> & Partial<Waiting>;

interface Heard {
  status: number;
  /** What was wrong, in the push service's own words. */
  detail: string;
  /** Nothing sent there will ever arrive. */
  gone: boolean;
  /** Whose word that is, when it isn't the server this was sent to. */
  from?: string;
}

/** A question that the service couldn't take for a phone. */
interface Owed {
  /** Its own key, which stays when it gets a new pass. */
  phone: string;
  item: string;
  since: number;
}

interface Refusal {
  why: string;
  /** Trying again may well work. */
  passes: boolean;
}

// Says nothing about whose board this is
const DEFAULT_CONTACT = "mailto:push@example.com";
/** What a later one replaces. */
const SUMMARY = "quiet-hours";
const VAPID_KEY = "vapid";
const TIDY_MS = 5_000;
const AGAIN_MS = [10_000, 60_000, 5 * 60_000, 15 * 60_000];
/** What phones still have to hear about, for when Board stops before they have. */
const OWED = "push-owed";
/** Then they have seen it on the board, or it is on a machine that doesn't come back. */
const OWED_MS = 7 * 24 * 3600_000;
/** An iPhone app is known by what Apple calls its phone. */
const APP = "apple:";
const APP_ENDPOINT = /^apple:[0-9a-f]{64,200}$/;
/** Or by the pass it got from the service, which doesn't tell a board what Apple calls it. */
const PASS = "relay:";
const PASS_ENDPOINT = /^relay:[\w-]{40,400}$/;
const BUNDLE_ID = /^[A-Za-z0-9.-]{1,155}$/;

const utf8 = new TextEncoder();
const b64url = (data: ArrayBuffer | Uint8Array) =>
  Buffer.from(data as Uint8Array).toString("base64url");
const unb64url = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));
const concat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));

/** The server sends to these URLs, so they must be a browser's push service and nothing else. */
function isPushService({ hostname }: URL): boolean {
  return (
    hostname === "fcm.googleapis.com" ||
    hostname.endsWith(".push.apple.com") ||
    hostname.endsWith(".push.services.mozilla.com") ||
    hostname.endsWith(".notify.windows.com")
  );
}

/** What a question is called where there is no room for its ID. */
const tagOf = (id: string) => new Bun.CryptoHasher("sha256").update(id).digest("base64url").slice(0, 12);

export const waitingNow = (items: NeedsYouItem[]): Waiting => ({
  count: items.length,
  open: items.map((i) => tagOf(i.id)),
});

export const appQuestion = (item: NeedsYouItem, showQuestion = true): AppQuestion => ({
  ...alertText(item, showQuestion),
  item: item.id,
  tag: tagOf(item.id),
  answers: alertAnswers(item, showQuestion),
});

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource };
  return new Uint8Array(await crypto.subtle.deriveBits(params, key, bytes * 8));
}

/** RFC 8291. `fixed` exists to check the result against the RFC's own example. */
export async function encryptPush(
  plaintext: string,
  sub: Pick<PushSubscriptionKeys, "p256dh" | "auth">,
  fixed?: { salt: Uint8Array; keys: CryptoKeyPair }
): Promise<Uint8Array> {
  const ecdh = { name: "ECDH", namedCurve: "P-256" };
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const keys =
    fixed?.keys ?? ((await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair);
  const serverPublic = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const clientPublic = unb64url(sub.p256dh);
  const clientKey = await crypto.subtle.importKey("raw", clientPublic, ecdh, false, []);
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: clientKey }, keys.privateKey, 256)
  );

  const keyInfo = concat(utf8.encode("WebPush: info\0"), clientPublic, serverPublic);
  const ikm = await hkdf(unb64url(sub.auth), shared, keyInfo, 32);
  const cek = await hkdf(salt, ikm, utf8.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, utf8.encode("Content-Encoding: nonce\0"), 12);

  const aes = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, ["encrypt"]);
  // 0x02 marks the last record
  const padded = concat(utf8.encode(plaintext), new Uint8Array([2]));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as BufferSource }, aes, padded as BufferSource);

  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = serverPublic.length;
  return concat(header, serverPublic, new Uint8Array(sealed));
}

export class PushSender {
  private allow: (endpoint: URL) => boolean;
  private contact: string;
  private vapid: Promise<{ privateKey: CryptoKey; publicKey: string }> | null = null;
  private apple: ApplePush | null;
  private appleServers: [string, string];
  private relay: Relay | null;
  private againMs: number[];
  /** When what the service couldn't take goes there again, by phone and question. */
  private waitingToGo = new Map<string, ReturnType<typeof setTimeout>>();
  private owed: Owed[];
  /** Whether the human wants no sound right now. Whoever makes this knows. */
  wantsQuiet = () => false;
  private tidyMs: number;
  private tidying: ReturnType<typeof setTimeout> | undefined;
  private items: NeedsYouItem[] | null = null;
  private waiting: Waiting = { count: 0, open: [] };
  private stopped = false;

  constructor(
    private db: BoardDb,
    opts: PushOptions = {}
  ) {
    this.allow = opts.allow ?? ((u) => u.protocol === "https:" && u.port === "" && isPushService(u));
    this.contact = opts.contact ?? setting("PUSH_CONTACT") ?? DEFAULT_CONTACT;
    this.apple = opts.apple ? new ApplePush(opts.apple) : null;
    this.appleServers = opts.appleServers ?? [PRODUCTION, SANDBOX];
    this.relay = opts.relay ? new Relay(opts.relay) : null;
    this.againMs = opts.againMs ?? AGAIN_MS;
    this.tidyMs = opts.tidyMs ?? TIDY_MS;
    this.owed = JSON.parse(db.getSetting(OWED) || "[]") as Owed[];
  }

  /** Identifies this board to push services. Kept, because subscriptions are tied to it. */
  private keys() {
    return (this.vapid ??= (async () => {
      const ecdsa = { name: "ECDSA", namedCurve: "P-256" };
      let stored = this.db.getSetting(VAPID_KEY);
      if (!stored) {
        const pair = (await crypto.subtle.generateKey(ecdsa, true, ["sign", "verify"])) as CryptoKeyPair;
        stored = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
        this.db.setSetting(VAPID_KEY, stored);
      }
      const jwk = JSON.parse(stored) as JsonWebKey;
      const privateKey = await crypto.subtle.importKey("jwk", jwk, ecdsa, false, ["sign"]);
      const publicKey = b64url(concat(new Uint8Array([4]), unb64url(jwk.x!), unb64url(jwk.y!)));
      return { privateKey, publicKey };
    })());
  }

  async publicKey(): Promise<string> {
    return (await this.keys()).publicKey;
  }

  /** Whether there is a key here for an iPhone app that somebody built and signed themselves. */
  get reachesApp(): boolean {
    return this.apple !== null;
  }

  /** Where the app from TestFlight gets a pass for this board, or null when this board doesn't send that way. */
  get relayAddress(): string | null {
    return this.relay?.address ?? null;
  }

  /**
   * Returns why the subscription can't be used, or null when it was saved. `device` is the machine it
   * came from, if the tailnet knows it, and `known` which of the human's own devices.
   */
  subscribe(input: unknown, device: string | null = null, keyId: string | null = null, known: string | null = null): string | null {
    const { endpoint, keys, showQuestion, topic } = (input ?? {}) as {
      endpoint?: unknown;
      keys?: Record<string, unknown>;
      showQuestion?: unknown;
      topic?: unknown;
    };
    const passed = typeof endpoint === "string" && PASS_ENDPOINT.test(endpoint);
    const app = passed || (typeof endpoint === "string" && APP_ENDPOINT.test(endpoint));
    if (passed && !this.relay) return "This board doesn't send through board.systems. Its README says how to turn that on.";
    if (app && !passed && !this.apple) return "This board has no key from Apple yet. Its README says how to give it one.";
    if (app && (typeof topic !== "string" || !BUNDLE_ID.test(topic))) return "`topic` must be the app's bundle ID.";
    if (!app && (typeof endpoint !== "string" || endpoint.length > 2048 || !this.allowed(endpoint))) {
      return "`endpoint` must be a browser push service.";
    }
    const { p256dh, auth } = keys ?? {};
    if (typeof p256dh !== "string" || typeof auth !== "string") return "`keys` is required.";
    const point = unb64url(p256dh);
    if (point.length !== 65 || point[0] !== 4 || unb64url(auth).length !== 16) return "`keys` is invalid.";
    this.db.savePushSubscription({
      endpoint: endpoint as string,
      p256dh,
      auth,
      device,
      ...(app && { topic: topic as string }),
      ...(typeof showQuestion === "boolean" && { showQuestion }),
    }, keyId, known);
    return null;
  }

  unsubscribe(endpoint: string): void {
    this.db.deletePushSubscription(endpoint);
  }

  /** Returns why the test didn't go out, or null when it did. */
  async test(endpoint: string): Promise<string | null> {
    const sub = this.db.listPushSubscriptions().find((s) => s.endpoint === endpoint);
    if (!sub) return "This device isn't subscribed. Turn alerts off and on again.";
    return (await this.send(sub, { title: "Board", body: "Alerts work on this device." }, "test"))?.why ?? null;
  }

  /**
   * `waiting` is every question that waits, this one included. Says whether trying again could reach more. With `reach`
   * that is up to the caller. Without, a phone that the service couldn't reach hears about it later.
   */
  async alert(item: NeedsYouItem, waiting: NeedsYouItem[], reach?: Reach): Promise<boolean> {
    this.owe(this.owed.filter((owed) => owed.item !== item.id));
    const { count, open } = waitingNow(waiting);
    const message = (sub: PushSubscriptionKeys) =>
      isApp(sub)
        ? { ...appQuestion(item, sub.showQuestion), count, open }
        : { ...alertText(item, sub.showQuestion), item: item.id, count };
    const missed = await this.sendAll(message, item.id, reach);
    for (const sub of reach ? [] : missed) {
      if (sub.endpoint.startsWith(PASS)) this.tellAgain({ phone: sub.p256dh, item: item.id, since: Date.now() });
    }
    return missed.length > 0;
  }

  /** Several questions in one. A tap opens the first of them. */
  async summary(text: AlertText, first: NeedsYouItem, waiting: NeedsYouItem[], reach: Reach): Promise<boolean> {
    const { count, open } = waitingNow(waiting);
    // Without a tag, which is what the app goes by to show a question and to take it away again
    const words = { ...text, item: first.id, count };
    const missed = await this.sendAll((sub) => (isApp(sub) ? { ...words, answers: null, open } : words), SUMMARY, reach);
    return missed.length > 0;
  }

  /** Reaches each device once. Returns those that it didn't, where trying again may well work. */
  private async sendAll(
    message: (sub: PushSubscriptionKeys) => PushMessage | AppMessage,
    alertKey: string,
    { told, heard }: Reach = { told: [], heard: () => {} }
  ): Promise<PushSubscriptionKeys[]> {
    const deviceOf = (sub: PushSubscriptionKeys) => tagOf(sub.device ?? sub.endpoint);
    const subs = this.subscriptions().filter((sub) => !told.includes(deviceOf(sub)));
    // This says it too
    if (told.length === 0) clearTimeout(this.tidying);

    const has = new Set<string>();
    const missed = new Set<PushSubscriptionKeys>();
    const send = async (sub: PushSubscriptionKeys): Promise<boolean> => {
      const refused = await this.send(sub, message(sub), alertKey);
      const device = deviceOf(sub);
      if (refused?.passes) missed.add(sub);
      if (refused) return false;
      if (!has.has(device)) heard(device);
      has.add(device);
      return true;
    };
    const inApp = new Map(subs.filter(isApp).map((sub) => [deviceOf(sub), send(sub)]));
    const inBrowsers = subs.map(async (sub) => {
      // A phone with the app has the web app too, maybe, and must not buzz twice
      if (!isApp(sub) && !(await inApp.get(deviceOf(sub)))) await send(sub);
    });
    await Promise.all([...inApp.values(), ...inBrowsers]);
    return [...missed].filter((sub) => !has.has(deviceOf(sub)));
  }

  /** Tells every device but `not` something that isn't a question from an agent, at once. Whoever calls it minds the quiet hours. */
  async tell(message: Pick<PushMessage, "title" | "body" | "item">, not?: string): Promise<void> {
    const subs = this.subscriptions().filter((sub) => !not || sub.device !== not);
    const inApp = subs.filter(isApp).map((sub) => ({ device: sub.device, went: this.send(sub, message).then((refused) => refused === null) }));
    const inBrowsers = subs.map(async (sub) => {
      if (isApp(sub)) return;
      // A phone with the app has the web app too, maybe. Only an alert that arrived there will do, since anybody can sign up an app
      const there = await Promise.all(inApp.filter((app) => sub.device && app.device === sub.device).map((app) => app.went));
      if (!there.includes(true)) await this.send(sub, message);
    });
    await Promise.all([...inApp.map((app) => app.went), ...inBrowsers]);
  }

  /**
   * Call with what waits whenever that may have changed: the app takes away what was answered elsewhere.
   * `more` is whether something came in without a sound, which only changes the number on the app.
   */
  changed(items: NeedsYouItem[], more = false): void {
    const { open: before } = this.waiting;
    this.items = items;
    this.waiting = waitingNow(items);
    this.catchUp(items);
    const open = new Set(this.waiting.open);
    const same = !more && before.every((tag) => open.has(tag));
    const phones = () => this.subscriptions().filter(isApp);
    if ((!this.apple && !this.relay) || same || phones().length === 0) return;
    clearTimeout(this.tidying);
    this.tidying = setTimeout(() => {
      for (const sub of phones()) {
        void this.send(sub, this.waiting).then((refused) => {
          if (refused?.passes && sub.endpoint.startsWith(PASS)) this.tidyAgain(sub.p256dh);
        });
      }
    }, this.tidyMs);
    this.tidying.unref?.();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.tidying);
    for (const timer of this.waitingToGo.values()) clearTimeout(timer);
    this.waitingToGo.clear();
  }

  /** Everybody who can be reached: a phone that came in through the service can't be while that is turned off. */
  private subscriptions(): PushSubscriptionKeys[] {
    return this.db.listPushSubscriptions().filter((sub) => this.relay !== null || !sub.endpoint.startsWith(PASS));
  }

  /** Whether there is something to go on with from before Board was started, which `changed` does. */
  get isBehind(): boolean {
    return this.items === null && this.relay !== null && this.owed.length > 0;
  }

  /** Forgets what was closed here or is too old, and goes on with the rest. Another machine's question may only be away with it. */
  private catchUp(items: NeedsYouItem[]): void {
    const open = new Set(items.map((item) => item.id));
    const now = Date.now();
    this.owe(this.owed.filter(({ item, since }) => now - since < OWED_MS && (open.has(item) || !item.startsWith("post:"))));
    for (const owed of this.relay ? this.owed : []) {
      if (open.has(owed.item) && !this.waitingToGo.has(`${owed.phone} ${owed.item}`)) this.tellAgain(owed);
    }
  }

  private owe(owed: Owed[]): void {
    if (this.stopped || (owed.length === this.owed.length && owed.every((o, i) => o === this.owed[i]))) return;
    this.owed = owed;
    this.db.setSetting(OWED, owed.length > 0 ? JSON.stringify(owed) : "");
  }

  /** Until the service takes it, the question is closed or the phone is gone. At night it waits, unless it is urgent. */
  private tellAgain(owed: Owed, tries = 0): void {
    const { phone, item: id } = owed;
    if (!this.owed.includes(owed)) this.owe([...this.owed.filter((o) => o.phone !== phone || o.item !== id), owed]);
    this.goLater(`${phone} ${id}`, this.againMs[Math.min(tries, this.againMs.length - 1)]!, async () => {
      const item = this.items?.find((i) => i.id === id);
      if (!item || !this.owed.includes(owed)) return;
      if (item.state !== "blocked" && this.wantsQuiet()) return this.tellAgain(owed, this.againMs.length);
      // Not owed while it is on its way: when Board stops right then, never is better than twice
      this.owe(this.owed.filter((o) => o !== owed));
      const sub = this.phoneWith(phone);
      const refused = sub && (await this.send(sub, { ...appQuestion(item, sub.showQuestion), ...this.waiting }, id));
      if (refused?.passes) this.tellAgain(owed, tries + 1);
    });
  }

  /** The number on the app and what is still open there. After a few tries the next change will do. */
  private tidyAgain(phone: string, tries = 0): void {
    const wait = this.againMs[tries];
    if (wait === undefined) return;
    this.goLater(`${phone} ${TIDY}`, wait, async () => {
      const sub = this.phoneWith(phone);
      const refused = sub && (await this.send(sub, this.waiting));
      if (refused?.passes) this.tidyAgain(phone, tries + 1);
    });
  }

  /** It may have a new pass since, or be gone. */
  private phoneWith(key: string): PushSubscriptionKeys | undefined {
    return this.subscriptions().find((sub) => isApp(sub) && sub.p256dh === key);
  }

  private goLater(name: string, ms: number, go: () => Promise<void>): void {
    if (this.stopped) return;
    clearTimeout(this.waitingToGo.get(name));
    const timer = setTimeout(() => {
      this.waitingToGo.delete(name);
      void go();
    }, ms);
    timer.unref?.();
    this.waitingToGo.set(name, timer);
  }

  private allowed(endpoint: string): boolean {
    try {
      return this.allow(new URL(endpoint));
    } catch {
      return false;
    }
  }

  private async send(
    sub: PushSubscriptionKeys,
    message: PushMessage | AppMessage,
    alertKey: string | null = null
  ): Promise<Refusal | null> {
    const app = isApp(sub);
    const relay = sub.endpoint.startsWith(PASS) ? this.relay : null;
    const endpointHost =
      relay?.host ?? (app ? new URL(PRODUCTION).hostname : URL.canParse(sub.endpoint) ? new URL(sub.endpoint).hostname : "invalid");
    const log = (status: number | null, error: string | null) => {
      // One that was still on its way when the board stopped can't be written down any more
      if (this.stopped) return;
      this.db.logPush({ alertKey, endpointHost, status, ok: error === null, error: error?.slice(0, 500) ?? null });
    };
    if (!app && !this.allowed(sub.endpoint)) {
      log(null, "Not a browser push service.");
      return { why: "Not a browser push service.", passes: false };
    }
    const how = alertKey === SUMMARY ? { name: SUMMARY, ttl: SUMMARY_TTL_SECONDS } : { ttl: TTL_SECONDS };
    try {
      const { status, detail, gone, from } = await (relay
        ? this.throughRelay(relay, sub, message, how)
        : app
          ? this.toApp(sub, message, how)
          : this.toBrowser(sub, message as PushMessage, how.ttl));
      if (status >= 200 && status < 300) {
        log(status, null);
        return null;
      }
      log(status, detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`);
      if (gone) {
        this.unsubscribe(sub.endpoint);
        return { why: "This device's subscription expired. Turn alerts off and on again.", passes: false };
      }
      console.error(`Push refused (${status} from ${endpointHost}): ${detail}`);
      const why = app ? `${from ?? "Apple"} refused it (${detail || status}).` : `The push service refused it (${status}).`;
      return { why, passes: status === 429 || status >= 500 };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log(null, errMsg);
      console.error(`Push failed: ${errMsg}`);
      return { why: `Could not reach ${relay?.host ?? (app ? "Apple" : "the push service")}.`, passes: true };
    }
  }

  private async toBrowser(sub: PushSubscriptionKeys, message: PushMessage, ttl: number): Promise<Heard> {
    const { privateKey, publicKey } = await this.keys();
    const claims = {
      aud: new URL(sub.endpoint).origin,
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: this.contact,
    };
    const token = await signedToken(privateKey, { typ: "JWT", alg: "ES256" }, claims);
    const res = await fetch(sub.endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: `vapid t=${token}, k=${publicKey}`,
        "content-type": "application/octet-stream",
        "content-encoding": "aes128gcm",
        ttl: String(ttl),
        urgency: "high",
      },
      body: (await encryptPush(JSON.stringify(message), sub)) as BodyInit,
    });
    const detail = res.ok ? "" : (await res.text()).slice(0, 200);
    // The browser dropped it
    return { status: res.status, detail, gone: res.status === 404 || res.status === 410 };
  }

  private async toApp(sub: PushSubscriptionKeys, message: AppMessage, { name, ttl }: { name?: string; ttl: number }): Promise<Heard> {
    if (!this.apple) return { status: 0, detail: "no key", gone: false };
    const quiet = message.title === undefined;
    // The newest word on what waits is enough
    const sending = { topic: sub.topic!, quiet, name: quiet ? TIDY : (message.tag ?? name), ttl };
    const payload = applePayload(await sealForApp(sub, message, quiet), quiet);
    const deviceToken = sub.endpoint.slice(APP.length);
    const send = (sandbox: boolean) => this.apple!.send(this.appleServers[sandbox ? 1 : 0], deviceToken, sending, payload);
    let heard = await send(sub.sandbox ?? false);
    // Which of Apple's servers knows a phone depends on how the app got on it, and only they can say
    if (heard.reason === "BadDeviceToken") {
      const other = await send(!sub.sandbox);
      // A key can be for one of them only, and then the first answer counts
      if (!refusesKey(other)) heard = other;
      if (other.status === 200) this.db.setPushSandbox(sub.endpoint, !sub.sandbox);
    }
    const gone = heard.status === 410 || ["BadDeviceToken", "DeviceTokenNotForTopic"].includes(heard.reason ?? "");
    return { status: heard.status, detail: heard.reason ?? "", gone };
  }

  private async throughRelay(
    relay: Relay,
    sub: PushSubscriptionKeys,
    message: AppMessage,
    { name, ttl }: { name?: string; ttl: number }
  ): Promise<Heard> {
    const quiet = message.title === undefined;
    const sealed = await sealForApp(sub, message, quiet);
    const heard = await relay.send(sub.endpoint.slice(PASS.length), sealed, { quiet, name: quiet ? TIDY : (message.tag ?? name), ttl });
    // Apple doesn't know the phone any more, or it took the pass back
    const gone = heard.status === 410;
    return { status: heard.status, detail: heard.reason ?? "", gone, from: heard.from === "apple" ? "Apple" : relay.host };
  }
}

/** The newest word on what waits is enough, so each takes the place of the one before. */
const TIDY = "tidy";

const isApp = (sub: PushSubscriptionKeys): boolean => Boolean(sub.topic);

/** What only the phone can read. What doesn't fit in what Apple carries is left to the board. */
async function sealForApp(sub: PushSubscriptionKeys, message: AppMessage, quiet: boolean): Promise<string> {
  const { open, answers, ...rest } = message;
  const shorter = [message, { ...rest, answers }, { ...rest, answers: answers && { ...answers, choices: [] } }, rest];
  let sealed = "";
  for (const words of shorter) {
    sealed = Buffer.from(await encryptPush(JSON.stringify(words), sub)).toString("base64");
    if (fits(applePayload(sealed, quiet))) break;
  }
  return sealed;
}
