import { type DoorOf, FIRST, hasRoom, inTime, LONGEST_MS } from "./door";
import { A_LOT, closed, refuse, ROUND_MS, TOO_LONG, type Visit, whole } from "./visit";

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

/** What Cloudflare charges, in millionths of a dollar. An hour of being awake is half a cent. To save takes 5, and a moment more of it. */
const PRICE = { request: 0.15, awakeSecond: 1.6, row: 1, load: 0.5, save: 7 };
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
const MOST_STREAMS = 10;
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
  /** One per answer that is on its way. */
  private answering = new Set<AbortController>();
  /** Board's own stream while a page is open, whose it is, and what it said last of the whole board. */
  private stream: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private followed: Visit | null = null;
  private newest = "";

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
    this.restSoon();
    try {
      if (req.headers.get("upgrade") !== "websocket") return await this.answer(visit, req);
      if (this.room.getWebSockets().length >= MOST_STREAMS) return closed(A_LOT, 429);
      const [theirs, ours] = Object.values(new WebSocketPair()) as [CloudSocket, CloudSocket];
      this.room.acceptWebSocket(ours);
      if (this.followed !== visit) void this.follow(visit);
      else if (this.newest) this.tell(this.newest, [ours]);
      visit.welcome();
      return new Response(null, { status: 101, webSocket: theirs } as ResponseInit);
    } finally {
      this.restSoon();
    }
  }

  /**
   * All of what Board answers, within the time there is. A board is awake for as long as a request is open, so
   * this holds for everything but the live updates, also for what Board can be asked one day. While it takes, the
   * board counts what it costs, and when it is put away nothing is waited for any more.
   */
  private async answer(visit: Visit, req: Request): Promise<Response> {
    const over = new AbortController();
    const { signal } = over;
    this.answering.add(over);
    const timer = setTimeout(() => over.abort(), LONGEST_MS);
    try {
      const isOver = new Promise<null>((done) => signal.addEventListener("abort", () => done(null)));
      const all = visit.handle(new Request(req, { signal })).then((res) => whole(res, signal));
      return (await Promise.race([all, isOver])) ?? (await this.isClosed())?.clone() ?? refuse(TOO_LONG, 503);
    } finally {
      clearTimeout(timer);
      this.answering.delete(over);
    }
  }

  webSocketClose(socket: CloudSocket): void {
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
      const kept = await inTime(this.env.KEPT.get(await this.key(until), "arrayBuffer")).catch(() => null);
      file = kept && new Uint8Array(await unzip(kept));
    }
    const visit = await this.make({ url, since, saved: file });
    this.awakeSince = awakeSince;
    this.until = until;
    this.visit = visit;
    if (this.room.getWebSockets().length > 0) void this.follow(visit);
    return visit;
  }

  /** The key says nothing about whose it is, not even to who can see the list of them. */
  private async key(until: number): Promise<string> {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.id));
    return `${until} ${[...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  /** Passes on what Board's own stream says, to every page that is open. It is written once for all of them. */
  private async follow(visit: Visit): Promise<void> {
    this.followed = visit;
    const reader = ((await visit.live()).body as ReadableStream<Uint8Array>).getReader();
    // Put away in the meantime, and the stream would go on without it
    if (this.visit !== visit) return void reader.cancel().catch(() => {});
    this.stream = reader;
    const decoder = new TextDecoder();
    let sentAt = 0;
    let waiting = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sendNewest = () => {
      clearTimeout(timer);
      timer = undefined;
      if (waiting) this.tell(waiting);
      waiting = "";
      sentAt = Date.now();
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return sendNewest();
      const said = decoder.decode(value, { stream: true });
      if (!said.startsWith("event: state\n")) {
        this.tell(said);
        continue;
      }
      waiting = this.newest = said;
      const wait = sentAt + EVERY_MS - Date.now();
      if (wait <= 0) sendNewest();
      else timer ??= setTimeout(sendNewest, wait);
    }
  }

  private tell(said: string, pages = this.room.getWebSockets()): void {
    for (const page of pages) {
      try {
        page.send(said);
      } catch {
        // It was just closed
      }
    }
  }

  private restSoon(): void {
    clearTimeout(this.timer);
    if (!this.visit) return;
    this.timer = setTimeout(() => void this.rest(), this.room.getWebSockets().length > 0 ? QUIET_MS : ALONE_MS);
  }

  private async rest(): Promise<void> {
    if (!this.visit) return;
    const isNeeded = this.answering.size > 0 || this.visit.isBusy;
    if (Date.now() < this.until && isNeeded && !(await this.isClosed())) return this.restSoon();
    this.putAway();
  }

  private putAway(): void {
    clearTimeout(this.timer);
    const { visit, until } = this;
    if (!visit) return;
    const bill = this.bill!;
    bill.spent += this.awake;
    this.visit = null;
    for (const over of this.answering) over.abort();
    void this.stream?.cancel().catch(() => {});
    this.stream = this.followed = null;
    this.newest = "";
    try {
      if (until <= Date.now()) this.saved = null;
      else if (visit.changed) this.save(visit, until, bill);
    } catch {
      // It goes on from what was saved before
    } finally {
      visit.stop();
    }
    // Or it would stay after its hour
    if (bill.until > Date.now()) this.room.waitUntil(this.writeDown(false));
  }

  private save(visit: Visit, until: number, bill: Bill): void {
    const file = visit.save();
    this.saved = { until, file };
    if (until - Date.now() <= LEAST_KEPT_MS) return;
    this.room.waitUntil(this.keep(until, file));
    bill.saved = true;
    bill.spent += PRICE.save;
  }

  private async keep(until: number, file: Uint8Array): Promise<void> {
    try {
      await inTime(this.env.KEPT.put(await this.key(until), new Uint8Array(await zip(file)), { expiration: Math.floor(until / 1000) }));
    } catch {
      // Then it is only here, and gone a little sooner
    }
  }
}

const through = (data: Uint8Array | ArrayBuffer, step: CompressionStream | DecompressionStream) =>
  new Response(new Response(data as BodyInit).body!.pipeThrough(step as unknown as TransformStream)).arrayBuffer();
const zip = (data: Uint8Array) => through(data, new CompressionStream("gzip"));
const unzip = (data: ArrayBuffer) => through(data, new DecompressionStream("gzip"));
