import { type DoorOf, FIRST, hasRoom } from "./door";
import { A_LOT, closed, ROUND_MS, type Visit } from "./visit";

/**
 * One visitor's board, wherever Cloudflare runs it. It is put away whenever nothing happens on it, and counts
 * what it costs: that is all a stranger can make it cost before its hour is over. It only spends what the door
 * let it have before, and Cloudflare may end it at any time without anything going uncounted.
 */

export interface CloudSocket extends WebSocket {
  accept(): void;
}
interface Room {
  acceptWebSocket(socket: CloudSocket): void;
  getWebSockets(): CloudSocket[];
  waitUntil(work: Promise<unknown>): void;
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    setAlarm(at: number): Promise<void>;
    deleteAll(): Promise<void>;
  };
}
export interface VisitorEnv {
  DOOR: DoorOf;
  /** Gone by itself at the time given with each. */
  KEPT: {
    get(key: string, as: "arrayBuffer"): Promise<ArrayBuffer | null>;
    put(key: string, value: Uint8Array, opts: { expiration: number }): Promise<void>;
  };
}
declare const WebSocketPair: new () => [CloudSocket, CloudSocket];

/** What Cloudflare charges, in millionths of a dollar. An hour of being awake is half a cent. */
const PRICE = { request: 0.15, awakeSecond: 1.6, row: 1, load: 0.5, save: 5 };
/** What the door writes when it lets a board have more. */
const ASKING = PRICE.request + 8 * PRICE.row;
/** That, and forgetting the board when its hour is over. */
const OPENING = ASKING + 4 * PRICE.row;
/** A tenth of a cent. Somebody who tries a few things costs a tenth of that. */
export const MOST_PER_BOARD = 1_000;
/** What it asks for at a time. That is about a minute of being awake. */
const STEP = 100;
/** With so much left it asks for more, and stops with what it takes to put it away. */
const SOON = 24;
const LAST = 14;
export const FULL = "The demo is full right now. Try again later.";

/** How long nothing has to happen before a board is put away, with somebody looking and without. */
const QUIET_MS = 3_000;
const ALONE_MS = 1_000;
/** Cloudflare doesn't keep anything for less than a minute. */
const LEAST_KEPT_MS = 60_000;
/** Pages that are open at the same time. */
const MOST_STREAMS = 5;
/** How often each of them gets the whole board, at most. Only the newest one matters. */
const EVERY_MS = 300;
/** Asks whether there is a board already, without opening it. */
export const THERE = "/there";

/** What it has cost in this hour. Kept, because whatever is only in memory goes when nothing happens for a while. */
interface Bill {
  until: number;
  spent: number;
  /** What the door let it have. */
  may: number;
  /** Whether what changed was kept too. */
  saved: boolean;
}

/** Which of their hours it is. One that comes back starts over, in the rhythm they began with. */
function hourOf(id: string, now = Date.now()): { since: number; until: number } {
  const began = Math.min(parseInt(id.slice(0, 8), 36), now);
  const since = now - ((now - began) % ROUND_MS);
  return { since, until: since + ROUND_MS };
}

export class VisitorsBoard {
  private visit: Visit | null = null;
  private until = 0;
  private id = "";
  private bill: Bill | null = null;
  /** Whether what is kept of the bill says that all it may is spent. */
  private isAllWritten = false;
  /** Where whoever asked last is. */
  private from = "";
  private awakeSince = 0;
  private asking: Promise<Response | null> | null = null;
  private opening: Promise<Visit> | null = null;
  /** What was saved last, for when it is needed again before this is gone too. */
  private saved: { until: number; file: Uint8Array } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** One per page that is open. */
  private streams = new Map<CloudSocket, ReadableStreamDefaultReader<Uint8Array>>();

  constructor(
    private room: Room,
    private env: VisitorEnv,
    private make: (opts: { url: string; since: number; saved: Uint8Array | null }) => Promise<Visit>
  ) {}

  async fetch(req: Request): Promise<Response> {
    this.id = req.headers.get("x-visitor") ?? this.id;
    this.from = req.headers.get("x-from") ?? this.from;
    const { origin, pathname } = new URL(req.url);
    if (pathname === THERE) return new Response(null, { status: (await this.hasOpened()) ? 204 : 404 });
    const no = await this.isClosed();
    if (no) {
      this.putAway();
      return no.clone();
    }
    this.bill!.spent += PRICE.request;
    const visit = await this.open(origin);
    try {
      if (req.headers.get("upgrade") !== "websocket") return await visit.handle(req);
      if (this.room.getWebSockets().length >= MOST_STREAMS) return closed(A_LOT, 429);
      const [theirs, ours] = Object.values(new WebSocketPair()) as [CloudSocket, CloudSocket];
      this.room.acceptWebSocket(ours);
      void this.follow(ours, visit);
      visit.welcome();
      return new Response(null, { status: 101, webSocket: theirs } as ResponseInit);
    } finally {
      this.restSoon();
    }
  }

  webSocketClose(socket: CloudSocket): void {
    void this.streams.get(socket)?.cancel();
    this.streams.delete(socket);
    // Not sent back by itself
    socket.close();
  }

  /** The hour is over. */
  async alarm(): Promise<void> {
    if (!(await this.hasOpened())) await this.room.storage.deleteAll();
  }

  private async hasOpened(): Promise<boolean> {
    this.bill ??= (await this.room.storage.get<Bill>("bill")) ?? null;
    return this.bill !== null && this.bill.until > Date.now();
  }

  /** Null when it may go on. */
  private isClosed(): Promise<Response | null> {
    return (this.asking ??= this.whyClosed().finally(() => (this.asking = null)));
  }

  /** The first time in an hour there has to be room for one more, and then for all that it costs. */
  private async whyClosed(): Promise<Response | null> {
    if (!(await this.hasOpened())) {
      // What is awake is still that of the hour before
      this.putAway();
      if (!(await hasRoom(this.env.DOOR, this.from, FIRST))) return closed(FULL, 503);
      const { until } = hourOf(this.id);
      this.bill = { until, spent: OPENING, may: FIRST, saved: false };
      this.isAllWritten = false;
      await Promise.all([this.writeDown(true), this.room.storage.setAlarm(until)]);
    }
    const bill = this.bill!;
    const more = Math.min(STEP, MOST_PER_BOARD - bill.may);
    if (more > 0 && this.cost + SOON >= bill.may && (await hasRoom(this.env.DOOR, this.from, more))) {
      bill.spent += ASKING;
      bill.may += more;
      this.isAllWritten = false;
      await this.writeDown(true);
    }
    if (this.cost + LAST < bill.may) return null;
    return bill.may < MOST_PER_BOARD ? closed(FULL, 503) : closed(A_LOT, 429);
  }

  /** While it is awake this says that all it may is spent, for when it ends before the real sum is written. */
  private async writeDown(isAwake: boolean): Promise<void> {
    const bill = this.bill!;
    if (isAwake && this.isAllWritten) return;
    this.isAllWritten = isAwake;
    bill.spent += PRICE.row;
    await this.room.storage.put("bill", isAwake ? { ...bill, spent: bill.may } : { ...bill });
  }

  private get cost(): number {
    return this.bill!.spent + this.awake;
  }
  private get awake(): number {
    return this.visit ? ((Date.now() - this.awakeSince) / 1000) * PRICE.awakeSecond : 0;
  }

  private open(url: string): Promise<Visit> {
    if (this.visit && Date.now() < this.until) return Promise.resolve(this.visit);
    return (this.opening ??= this.start(url).finally(() => (this.opening = null)));
  }

  private async start(url: string): Promise<Visit> {
    this.putAway();
    const awakeSince = Date.now();
    await this.writeDown(true);
    const { since, until } = hourOf(this.id);
    let file = this.saved?.until === until ? this.saved.file : null;
    if (!file && this.bill!.saved) {
      this.bill!.spent += PRICE.load;
      const kept = await this.env.KEPT.get(await this.key(until), "arrayBuffer").catch(() => null);
      file = kept && new Uint8Array(await unzip(kept));
    }
    const visit = await this.make({ url, since, saved: file });
    this.awakeSince = awakeSince;
    this.until = until;
    this.visit = visit;
    for (const socket of this.room.getWebSockets()) void this.follow(socket, visit);
    return visit;
  }

  /** The key says nothing about whose it is, not even to who can see the list of them. */
  private async key(until: number): Promise<string> {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.id));
    return `${until} ${[...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  /** Passes on what Board's own stream says. */
  private async follow(socket: CloudSocket, visit: Visit): Promise<void> {
    const res = await visit.live();
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    this.streams.set(socket, reader);
    const decoder = new TextDecoder();
    let newest = "";
    let sentAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const send = (text: string) => {
      try {
        if (text) socket.send(text);
      } catch {
        void reader.cancel().catch(() => {});
      }
    };
    const sendNewest = () => {
      clearTimeout(timer);
      timer = undefined;
      send(newest);
      newest = "";
      sentAt = Date.now();
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return sendNewest();
        const said = decoder.decode(value, { stream: true });
        if (!said.startsWith("event: state\n")) {
          send(said);
          continue;
        }
        newest = said;
        const wait = sentAt + EVERY_MS - Date.now();
        if (wait <= 0) sendNewest();
        else timer ??= setTimeout(sendNewest, wait);
      }
    } catch {
      void reader.cancel().catch(() => {});
    }
  }

  private restSoon(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.rest(), this.room.getWebSockets().length > 0 ? QUIET_MS : ALONE_MS);
  }

  private async rest(): Promise<void> {
    if (!this.visit) return;
    if (Date.now() < this.until && this.visit.isBusy && !(await this.isClosed())) return this.restSoon();
    this.putAway();
  }

  private putAway(): void {
    clearTimeout(this.timer);
    const { visit, until, bill } = this;
    if (!visit) return;
    const awake = this.awake;
    this.visit = null;
    for (const reader of this.streams.values()) void reader.cancel().catch(() => {});
    this.streams.clear();
    if (until <= Date.now()) this.saved = null;
    else if (visit.changed) {
      const file = visit.save();
      this.saved = { until, file };
      if (until - Date.now() > LEAST_KEPT_MS) {
        this.room.waitUntil(this.keep(until, file));
        bill!.saved = true;
        bill!.spent += PRICE.save;
      }
    }
    visit.stop();
    bill!.spent += awake;
    // Or it would stay after its hour
    if (bill!.until > Date.now()) this.room.waitUntil(this.writeDown(false));
  }

  private async keep(until: number, file: Uint8Array): Promise<void> {
    try {
      await this.env.KEPT.put(await this.key(until), new Uint8Array(await zip(file)), { expiration: Math.floor(until / 1000) });
    } catch {
      // Then it is only here, and gone a little sooner
    }
  }
}

const through = (data: Uint8Array | ArrayBuffer, step: CompressionStream | DecompressionStream) =>
  new Response(new Response(data as BodyInit).body!.pipeThrough(step as unknown as TransformStream)).arrayBuffer();
const zip = (data: Uint8Array) => through(data, new CompressionStream("gzip"));
const unzip = (data: ArrayBuffer) => through(data, new DecompressionStream("gzip"));
