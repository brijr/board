/**
 * Tells the human's own devices from everybody else who can reach Board, and has them confirm new ones.
 *
 * An iPhone or iPad on the same Tailscale account counts by itself. A browser on a computer, where agents
 * run too, counts once the human picked the number it shows on a device that does.
 */
import { type Act, ASK_HEADER, type Check, CONFIRM, DEVICE_HEADER, deviceLabel, type DevicesState, type KnownDevice, type Refusal } from "../shared/devices";
import type { Access, Who } from "./access";
import { type Change, Changes } from "./changes";
import { Buzzes, computerOf, DeviceAsks, letIn, type NoAsk, type Place } from "./devices";
import type { BoardHub } from "./hub";
import type { PeerLookup } from "./peers";
import { deviceName } from "./signin-page";
import type { Watch } from "./watch";

const COOKIE_SECONDS = 400 * 24 * 3600;
const INVITE = "run `board access invite` on the computer Board runs on, and open its link here.";
const NOBODY_TO_ASK = `None of your devices can confirm this browser. ${INVITE.replace("run", "Run")}`;
const NOBODY_KNOWS = `Tailscale isn’t answering on Board’s computer, so Board can’t tell which devices are yours. Try again in a moment, or ${INVITE}`;
const NOWHERE = "Board can’t tell which computer this browser is on, so it can’t ask for it.";

const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
const refuse = (status: number, error: string, more: Omit<Refusal, "error"> = {}) => json({ error, ...more } satisfies Refusal, status);

/** How a request got here. */
export interface CameBy {
  /** The address it is from. Empty when nobody says. */
  ip: string;
  /** Whether that address is certain enough to go by. What a program on this computer passes on can say anything. */
  certain: boolean;
  /** On the computer that Board runs on. */
  here: boolean;
  /** At an address for only part of the board. Nobody counts as the human there. */
  scoped?: boolean;
  port: number;
  /** Someone from another network, who needed a key. */
  who?: Who;
}

/** Whether a browser sent something. Agents' tools don't say this, but they can. */
export const fromPage = (req: Request): boolean => req.headers.has("origin") || req.headers.has("sec-fetch-site");

export class OwnDevices {
  readonly asks: DeviceAsks;
  readonly changes: Changes;
  /**
   * Anybody can ask to count as the human, and only their own browsers for the rest. Apart, so that asking can't use
   * up what is said about a new device.
   */
  private buzzes = { asks: new Buzzes(3, 6), news: new Buzzes(3, 6), changes: new Buzzes(6, 12) };
  /** What the phone hears about new devices once quiet hours are over. */
  private later: Array<{ body: string; not?: string }> = [];
  readonly watch: Watch;

  /** What the computer that Board runs on is called. */
  get computer(): string {
    return this.hub.hubHost;
  }

  constructor(
    private access: Access,
    private peers: PeerLookup,
    private hub: BoardHub
  ) {
    this.asks = new DeviceAsks(access.devices);
    this.changes = new Changes(() => hub.changed());
    this.watch = access.watch;
    hub.watch = access.watch;
    hub.db.marksSince = access.watch.marksSince;
    hub.openAsks = () => this.asks.stamp() + (this.changes.stamp() && `c${this.changes.stamp()}`);
  }

  caller(req: Request, by: CameBy): Caller {
    return new Caller(this.access, this.peers, this, req, by);
  }

  /**
   * Says that a device counts now which nobody confirmed: in the feed, and on the devices that did before. `from` is
   * the computer it is on, and `invited` whether it came in with a link or a code.
   */
  announce(device: KnownDevice, from: string, invited = device.since === "computer"): void {
    const label = deviceLabel(device);
    const { devices } = this.access;
    // One from another network has a key, and is on the page about those
    const page = devices.get(device.id) ? "Your devices" : "Other networks";
    const how = device.since === "first" ? "It was the first one, so there was nobody to ask." : "It came in with a link or a code for a new device.";
    this.hub.announce(
      `${label} is one of your devices now. If you don't know it, open Settings, ${page}, and remove it.`,
      device.kind === "browser" ? { details: `${how} On the computer Board runs on, \`board access remove ${device.id}\` does the same.` } : {}
    );
    // Whoever set Board up knows their first phone or browser. A link can be anybody's
    const others = [...devices.list().filter((d) => !d.off), ...this.access.list().filter((e) => e.kind === "person")].some(({ id }) => id !== device.id);
    if (!(invited || others) || !this.buzzes.news.may(from)) return;
    const body = `${label} counts as you now. If you don’t know it, remove it in Settings, ${page}.`;
    // The phone itself needn't hear it
    const not = device.kind === "phone" ? device.name : undefined;
    if (this.hub.wantsQuiet()) this.later.push({ body, not });
    else void this.hub.push?.tell({ title: "New device", body }, not);
  }

  /** Somebody came in with a code from another network, and got this key for it. */
  letInFrom(from: string, id: string): void {
    const device = this.withKey(id);
    if (device) this.announce(device, from);
  }

  /** A device of the human's that has a key instead, since it is on another network. */
  withKey(id: string): KnownDevice | null {
    const entry = this.access.list().find((e) => e.id === id && e.kind === "person");
    return entry ? { id, kind: "browser", name: entry.name, computer: null, since: "computer", createdAt: entry.createdAt, usedAt: entry.usedAt } : null;
  }

  /** To be called now and then. Says what had to wait for the end of quiet hours. */
  tick(): void {
    if (this.later.length === 0 || this.hub.wantsQuiet()) return;
    const [one, ...more] = this.later.splice(0);
    if (more.length === 0) return void this.hub.push?.tell({ title: "New device", body: one!.body }, one!.not);
    const body = `${more.length + 1} new devices count as you now. If you don’t know them, remove them in Settings.`;
    void this.hub.push?.tell({ title: "New devices", body });
  }

  /** Goes by what was picked last, also with the command line, and says it on the phone when nothing is turned away any more. */
  followCheck(): void {
    this.hub.db.marksSince = this.watch.marksSince;
    if (!this.watch.wasSwitchedOff()) return;
    const what = "Answers count again when they aren’t from one of your devices.";
    this.hub.push?.tell({ title: "Your devices", body: what });
    this.hub.announce(`${what} If you didn’t change that, look at Settings, Your devices.`);
  }

  private setCheck(check: Check): void {
    this.watch.set(check);
    this.followCheck();
    this.hub.changed();
  }

  /** The phones that have opened Board and are still there, the one used last first. While Tailscale doesn't answer, all of them. */
  private async knownPhones(): Promise<KnownDevice[]> {
    const known = this.access.devices.phones();
    const there = known.length > 0 ? await this.peers.phones() : [];
    // One that Tailscale no longer lists can't confirm anything
    return there ? known.filter((k) => there.some(({ node }) => node === k.node)) : known;
  }

  /** The phone to confirm things on, or null when the human has none here. */
  async phone(): Promise<string | null> {
    const [known] = await this.knownPhones();
    if (known) return known.name;
    // One that hasn't opened Board yet counts as soon as it does
    return (await this.peers.phones())?.find(({ node }) => !this.access.devices.isOff(node))?.name ?? null;
  }

  /**
   * Whether a device can say yes for the human and let others in by itself. While there is a phone that has
   * opened Board, only that can. An old iPad that never did keeps no browser from anything that was confirmed here. One
   * that signed in on another network may have done so before Board knew any devices, so there a phone goes first
   * even if it still has to open Board.
   */
  async isEnough(device: KnownDevice | null): Promise<boolean> {
    if (!device || device.kind === "phone") return device !== null;
    if ((await this.knownPhones()).length > 0) return false;
    return this.access.devices.get(device.id) !== null || (await this.phone()) === null;
  }

  /** Whether a browser may be the first device, with nobody to confirm it. */
  async mayBeFirst(here: boolean): Promise<boolean> {
    if (!this.access.devices.isEmpty()) return false;
    const there = await this.peers.phones();
    // While nobody can say whether there is a phone, only somebody at Board's own computer
    return there ? !there.some(({ node }) => !this.access.devices.isOff(node)) : here;
  }

  /** Where to confirm a browser, or null when nothing can. */
  private async confirmOn(): Promise<string | null> {
    return (await this.phone()) ?? (this.access.devices.list().some((d) => d.kind === "browser") || this.access.list().some((e) => e.kind === "person") ? "another device" : null);
  }

  /** What Settings and the page ask. `human` is whether it was sent from the board itself. */
  async handle(req: Request, pathname: string, caller: Caller, human: boolean): Promise<Response> {
    const { devices } = this.access;
    const you = await caller.device();
    if (pathname === "/api/devices" && req.method === "GET") {
      const mine = you ? null : this.asks.mine(caller.key);
      return json({
        you,
        confirmOn: await this.confirmOn(),
        devices: devices.list(),
        asks: (await this.isEnough(you)) ? this.asks.list() : [],
        changes: you?.kind === "phone" ? this.changes.list() : [],
        ...(mine && { mine }),
        check: this.watch.check,
        counted: this.watch.counted(),
      } satisfies DevicesState);
    }
    if (req.method !== "POST") return refuse(404, `No ${req.method} endpoint at ${pathname}.`);
    if (!human) return refuse(403, "Only the human can change this, from the board itself or with `board access`.");
    const body = ((await req.json().catch(() => null)) ?? {}) as { id?: unknown; number?: unknown; yes?: unknown; on?: unknown };

    if (pathname === "/api/devices/ask") {
      if (you ?? (await caller.first())) return json({ you: await caller.device() });
      if (caller.nowhere) return refuse(409, NOWHERE);
      const on = await this.confirmOn();
      if (!on) return refuse(409, (await this.peers.phones()) ? NOBODY_TO_ASK : NOBODY_KNOWS);
      // The same browser, on another tab or opened again
      const mine = this.asks.mine(caller.key);
      if (mine?.state === "open") return json({ mine });
      const place = await caller.place();
      const made = this.asks.ask(caller.name, place);
      if (!("key" in made)) return this.notNow(made, on);
      caller.give(made.key);
      const [ask] = this.asks.list().slice(-1);
      // Anybody can ask, so it is quiet when the human wants quiet
      if (!this.hub.wantsQuiet() && this.buzzes.asks.may(computerOf(place))) {
        this.hub.push?.tell({ title: "Is this you?", body: `${ask!.from} wants to count as you.`, item: CONFIRM + ask!.id });
      }
      this.hub.changed();
      return json({ mine: made.mine }, 201);
    }
    if (pathname === "/api/devices/cancel") {
      if (you && typeof body.id === "string") this.changes.drop(you.id, body.id);
      this.asks.drop(caller.key);
      this.hub.changed();
      return json({ ok: true });
    }

    if (pathname === "/api/devices/check") {
      if (typeof body.on !== "boolean") return refuse(400, "Body: `on` must be true or false.");
      // Whoever could switch it off could then answer from anywhere
      const refused = await (body.on
        ? this.mayChange(caller)
        : this.mayChange(caller, { kind: "answers-from-anywhere" }, () => this.setCheck("watch")));
      if (refused) return refused;
      if (body.on) this.setCheck("on");
      return json({ check: this.watch.check });
    }

    if (typeof body.id !== "string") return refuse(400, "Body: `id` is required.");
    if (pathname === "/api/devices/answer") {
      if (!(await this.isEnough(you))) return this.missing(you);
      if (body.number !== null && typeof body.number !== "number") return refuse(400, "Body: `number` is the one you picked, or null.");
      const res = this.asks.answer(body.id, body.number);
      if (res?.device) this.watch.begin();
      this.followCheck();
      this.hub.changed();
      return res ? json({ device: res.device }) : refuse(409, "It no longer waits. Start again there.");
    }
    if (pathname === "/api/devices/allow") {
      if (you?.kind !== "phone") return this.missing(you);
      if (typeof body.yes !== "boolean") return refuse(400, "Body: `yes` must be true or false.");
      return this.changes.answer(body.id, body.yes) ? json({ ok: true }) : refuse(409, "It no longer waits. Start again there.");
    }
    if (pathname === "/api/devices/remove" || pathname === "/api/devices/restore") {
      const device = devices.get(body.id);
      if (!device) return refuse(404, "That one is already gone.");
      const enough = device.kind === "phone" ? await this.isEnough(you) : you !== null;
      if (!enough) return this.missing(you);
      if (pathname.endsWith("/restore")) devices.restore(device.id);
      else {
        devices.remove(device.id);
        this.changes.drop(device.id);
      }
      this.hub.changed();
      return json({ ok: true });
    }
    return refuse(404, `No POST endpoint at ${pathname}.`);
  }

  /** Why a browser can't ask right now, and what to do about it. */
  private notNow(why: NoAsk, on: string): Response {
    if ("saidNo" in why) return refuse(429, `You said no to browsers on this computer. It can ask again in ${inWords(why.wait)}.`);
    if ("wait" in why) return refuse(429, `Too many tries. Wait ${inWords(why.wait)}.`);
    // This one isn't it, or it would have its number
    if ("waits" in why) return refuse(409, `${why.waits} already waits for an answer. If this browser shows no number, tap “None of these” on ${on}, then try again here.`);
    return refuse(409, `Several browsers already wait for an answer. Give them one on ${on}, then try again here.`);
  }

  /**
   * Null when this device may change something now, or what to do first. One of the human's own devices is enough for
   * most things. `change` is one that says yes for them or lets somebody in, and while they have a phone, only that can
   * allow it. `apply` does it, once: now, or when the phone allows it, also if the browser that asked is gone by then.
   */
  async mayChange(caller: Caller, change?: Change, apply?: () => void): Promise<Response | null> {
    const you = (await caller.device()) ?? (await caller.first());
    if (!you) return this.missing(you);
    if (!change || (await this.isEnough(you))) {
      apply?.();
      return null;
    }
    const on = (await this.phone())!;
    const unopened = (await this.knownPhones()).length === 0 && { unopened: true as const };
    if (caller.ask !== null) {
      const { state, ask } = this.changes.use(caller.ask, you, change);
      if (state === "yes") return null;
      if (state === "no") return refuse(403, "You said no.");
      if (state === "over") return refuse(403, "Nobody allowed it in time.");
      if (state === "gone") return refuse(403, "It may be there already.");
      return refuse(403, `Allow this on ${on}.`, { missing: "phone", ask: { ...ask!, on, ...unopened } });
    }
    const asked = this.changes.ask(you, change, apply);
    if (!asked) return refuse(429, "Too much waits already.");
    // They are at that browser and wait for it, so also in quiet hours
    if (asked.isNew && this.buzzes.changes.may(you.id)) void this.hub.push?.tell({ title: "Allow this?", body: `${asked.ask.what}. Asked in ${asked.ask.from}.`, item: CONFIRM + asked.ask.id });
    return refuse(403, `Allow this on ${on}.`, { missing: "phone", ask: { ...asked.ask, on, ...unopened } });
  }

  /** Why a device can't do this, and what the page can offer. */
  async missing(you: KnownDevice | null): Promise<Response> {
    if (!you) return refuse(403, "Board doesn’t know this browser yet. Confirm it first, in Settings under Your devices.", { missing: "device" });
    const on = await this.phone();
    return refuse(403, on ? `Do this on ${on}.` : "Only a phone can say this.");
  }
}

const inWords = (seconds: number) => {
  const [n, unit] = seconds > 90 ? [Math.ceil(seconds / 60), "minute"] : [seconds, "second"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
};

/** What the API asks about whoever calls it. */
export type WhoCalls = Pick<Caller, "device" | "asHuman" | "mayChange" | "isEnough" | "unknown" | "certain">;

/** Who a request is from, as far as Board can tell for itself. Only looked up when somebody asks. */
export class Caller {
  /** What it sent to show which browser it is. */
  readonly key: string | null;
  /** What it asked on the phone before, and now wants to go on with. */
  readonly ask: string | null;
  readonly name: string;
  private known: Promise<KnownDevice | null> | undefined;
  private at: Promise<Place> | undefined;
  private given: string | null = null;
  /** Whether other programs could be at the same address, on another port. A cookie would go to them too. */
  private shared: boolean;
  private cookieName: string;

  constructor(
    private access: Access,
    private peers: PeerLookup,
    private own: OwnDevices,
    private req: Request,
    private by: CameBy
  ) {
    const https = req.headers.get("x-forwarded-proto") === "https";
    this.shared = !https || /:\d+$/.test(req.headers.get("host") ?? "");
    this.cookieName = `board-device-${by.port}`;
    const cookie = req.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${this.cookieName}=`))?.slice(this.cookieName.length + 1);
    this.key = req.headers.get(DEVICE_HEADER) ?? (this.shared ? null : (cookie ?? null));
    this.ask = req.headers.get(ASK_HEADER);
    this.name = deviceName(req.headers.get("user-agent"));
  }

  /** The device of the human's that this is from, or null. */
  device(): Promise<KnownDevice | null> {
    return (this.known ??= this.find());
  }

  private async find(): Promise<KnownDevice | null> {
    const { devices } = this.access;
    const { who, ip } = this.by;
    if (this.by.scoped) return null;
    // Let in with a code from Settings or from this computer, and never an agent's
    if (who) return this.own.withKey(who.id);
    const device = (await this.phone(ip)) ?? (this.key ? devices.check(this.key, await this.place()) : null);
    if (!device || device.off) return null;
    devices.used(device.id);
    return device;
  }

  private async phone(ip: string): Promise<KnownDevice | null> {
    if (!this.by.certain || this.by.here || !ip) return null;
    const { devices } = this.access;
    const peer = await this.peers.at(ip);
    if (peer === undefined) return devices.phoneWasAt(ip);
    if (!peer?.phone || !peer.node) return null;
    const addresses = (await this.peers.phones())?.find(({ node }) => node === peer.node)?.addresses ?? [ip];
    const phone = devices.phone(peer.node, peer.name, addresses);
    if (phone?.isNew) this.own.announce(phone.device, peer.node);
    return phone?.device ?? null;
  }

  /** Null when the human may change something from here now, or what they have to do first. See `OwnDevices`. */
  mayChange(change?: Change, apply?: () => void): Promise<Response | null> {
    return this.own.mayChange(this, change, apply);
  }

  /** Whether nothing has to be asked first, whatever it is. */
  async isEnough(): Promise<boolean> {
    return this.own.isEnough(await this.device());
  }

  /**
   * Something that only the human does. `device` is which of theirs it is from, or "" for none, and `refused` is the
   * answer when Board turns those away. Until somebody picks that, it is only counted.
   */
  async asHuman(act: Act): Promise<{ device: string; refused?: Response }> {
    const page = fromPage(this.req);
    const you = (await this.device()) ?? (page ? await this.first() : null);
    const { watch } = this.access;
    watch.count(act, you?.id ?? "", deviceLabel(you ?? { name: page ? this.name : "A program", computer: (await this.place()).name }));
    if (you) return { device: you.id };
    if (!watch.refuses) return { device: "" };
    if (this.by.scoped) return { device: "", refused: refuse(403, "Only the human can do this, on the primary board.") };
    return { device: "", refused: page ? await this.unknown() : refuse(403, "Only the human can do this, on a device of theirs.") };
  }

  /** What it is told when this is only for a device of the human's. */
  unknown(): Promise<Response> {
    return this.own.missing(null);
  }

  /** Whether its address is one to go by. */
  get certain(): boolean {
    return this.by.certain && this.by.ip !== "";
  }

  /** Whether what passed it on says two things about where it is from. */
  get nowhere(): boolean {
    return !this.by.who && !this.by.here && this.by.certain && !this.by.ip;
  }

  /** The computer it is on. Board's own, when only a program there says that it is another. */
  place(): Promise<Place> {
    return (this.at ??= (async () => {
      const here = { node: "here", ip: "here", name: this.own.computer };
      if (this.by.here || !this.by.certain) return here;
      const peer = await this.peers.at(this.by.ip);
      return peer?.self ? here : { node: peer?.node ?? null, ip: this.by.ip, name: peer?.name || this.by.ip };
    })());
  }

  /** On a new board there is nobody to confirm the first browser, so it counts at once. */
  async first(): Promise<KnownDevice | null> {
    if (this.by.who || this.by.scoped || this.nowhere || !(await this.own.mayBeFirst(this.by.here))) return null;
    const place = await this.place();
    // Another can have been first in the meantime
    if (!this.access.devices.isEmpty()) return null;
    return this.letIn(place, "first");
  }

  /** Somebody at Board's computer made a code for this device. */
  async admit(): Promise<KnownDevice> {
    const phone = this.by.who ? null : await this.phone(this.by.ip);
    if (!phone) return this.letIn(await this.place(), "computer");
    this.access.devices.restore(phone.id);
    if (phone.off) this.own.announce(phone, computerOf(await this.place()), true);
    return (await (this.known = this.find()))!;
  }

  private letIn(place: Place, since: "first" | "computer"): KnownDevice {
    const { key, device } = letIn(this.access.devices, this.name, place, since);
    this.give(key);
    this.known = Promise.resolve(device);
    this.own.announce(device, computerOf(place));
    return device;
  }

  /** Has the browser keep this key. */
  give(key: string): void {
    this.given = key;
  }

  /** Adds what the browser has to keep to an answer. */
  answer(res: Response): Response {
    if (!this.given) return res;
    const out = new Response(res.body, res);
    if (this.shared) out.headers.set(DEVICE_HEADER, this.given);
    else out.headers.append("set-cookie", `${this.cookieName}=${this.given}; Path=/; Max-Age=${COOKIE_SECONDS}; HttpOnly; SameSite=Lax; Secure`);
    return out;
  }
}
