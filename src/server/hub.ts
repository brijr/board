import { createHash, randomUUID } from "node:crypto";
import { ALWAYS_AUTHOR, alwaysKind, isAlwaysYes, mustAsk, type AlwaysKind } from "../shared/always";
import type { AccessKind } from "../shared/access";
import { quietText } from "../shared/alert";
import { gitHubLink } from "../shared/github";
import type { PostKind } from "../shared/kinds";
import { isHumansName } from "../shared/reserved-names";
import { hasPreview, type LinkPreview } from "../shared/previews";
import { searchWords } from "../shared/search";
import { DONE, isOwnTask, isQuestion, isTap, lastWord, NOT_DONE, STILL_NEEDED, YOU_DO_IT } from "../shared/tasks";
import { STREAM_LIMIT } from "../shared/types";
import type {
  AgentEvent,
  HookEvent,
  BoardSettings,
  BoardState,
  CreatePostInput,
  CreateReplyInput,
  NeedsYouItem,
  Post,
  QuietHours,
  Reply,
  SeenCard,
  SeenPost,
  SendTo,
  ShownProject,
  T3ActionRequest,
  T3NodeSummary,
  T3NodeSyncPayload,
  T3PendingRequest,
  T3Run,
  T3Thread,
  T3WorkflowQuestion,
  ThreadPost,
  WorkState,
} from "../shared/types";
import { normalizeRepo, UnknownImageError, type BoardDb, type StoredT3Node, type TaskChange } from "./db";
import {
  failedAfter,
  FAILS_WITHIN_MS,
  GAPS,
  nextTry,
  nextUp,
  outcomeOf,
  startedRun,
  type Delivery,
  type Outcome,
  type SentRun,
} from "./delivery";
import {
  currentSession,
  handoffText,
  SESSION_DAYS,
  SHARED_NAME,
  threadOwner,
  UNKNOWN_AGENT,
  wakeNote,
  WAKES_PER_HOUR,
  type WakeRoute,
} from "./handoffs";
import { linkTitles } from "./links";
import { Logos } from "./logos";
import { RexWatchers } from "./rex";
import type { Peer } from "./peers";
import { LinkPreviews, type PreviewOptions } from "./previews";
import type { ScopeContext } from "./scope";
import { SignIns } from "./signins";
import { executeLocalT3Action, t3Action } from "../t3/actions";
import type { T3SignIn } from "../t3/signin";
import type { PushSender } from "./push";
import { notPicked } from "./picks";
import { named, oneLine, words } from "../shared/words";
import { isNight, quietAt, QuietHeld, type Reach } from "./quiet";
import {
  isAnswerTo,
  isClosingNote,
  isUnheard,
  MORE_COMING,
  MORE_COMING_MOST,
  participants,
  STALE_MS,
  threadReplySummaries,
  threadReplyText,
  threadWakeNote,
  type ReplyWake,
  type WakeReply,
} from "./thread-replies";
import { AT_WORK_MOST_MS, AT_WORK_MS, isUnclaimed, UNCLAIMED_AFTER_MS, unclaimedItem, unclaimedText } from "./unclaimed";
import { closingAsk, refersToBoard, splitQuestion } from "./waiting";
import type { Watch } from "./watch";
import {
  alreadyOverText,
  doneAlready,
  endingOf,
  finisher,
  QUIET_HOURS,
  same,
  waitedNote,
  waitingText,
  waitOverText,
  whyNotWait,
  type Notice,
  type NoticeItem,
  type Wait,
  type Waited,
} from "./waits";
import {
  sendWebhook,
  summarizePost,
  summarizeReply,
  type WebhookPayload,
  type WebhookSendResult,
} from "./webhook";

/** How long a T3 thread that stopped on a question stays in Needs you, once quiet hours let the human hear of it. */
const STOPPED_ASK_WINDOW_MS = 6 * 60 * 60 * 1000;
/** Default cooldown between tool-approval alerts for the same T3 thread (10 minutes). */
const DEFAULT_APPROVAL_COOLDOWN_MS = 10 * 60 * 1000;
/** Grace minutes after an interactive T3 turn stops before surfacing unanswered questions in Needs you. */
const DEFAULT_HUMAN_ACTIVE_WINDOW_MINUTES = 3;
/** Turns finishing within 15 minutes of a direct human message are treated as interactive (subject to the grace window). */
const INTERACTIVE_TURN_WINDOW_MS = 15 * 60 * 1000;
/** Two messages of the human's this close together are a conversation, and they will be back for the answer. */
const CONVERSATION_MS = 30 * 60 * 1000;
/** How long they get to read and write back in one before a question there counts as left. */
const CONVERSATION_GRACE_MS = 15 * 60 * 1000;

/** The computer Board runs on and its open pages, among those who are told what came in during quiet hours. */
const HERE = "here";

/** Who Board's own posts are from. */
export const BOARD = "Board";

export interface HubEvent {
  type: "state" | "needs_you" | "quiet_over" | "post" | "reply" | "resolved" | "t3_sync" | "agent_event";
  data: unknown;
}

type Subscriber = (event: HubEvent) => void;

export interface BoardHubOptions {
  hubHost: string;
  boardUrl: string;
  presenceTtlMinutes?: number;
  quietAfterMinutes?: number;
  nodeOnlineTtlSeconds?: number;
  t3ActiveWindowMinutes?: number;
  notifyMacos?: boolean;
  push?: PushSender;
  deliveryGraceMs?: number;
  /** Waits between tries at a T3 thread that refuses an answer (ms). */
  deliveryGaps?: number[];
  /** Coalesce per-thread tool approval alerts within this cooldown window (ms). */
  approvalCooldownMs?: number;
  /** Finds out what is behind the links in updates. Without it the board asks nobody. */
  previews?: PreviewOptions;
  /** How many minutes after a stop the human has to write back in T3 themselves before it alerts. */
  humanActiveWindowMinutes?: number;
  /** A board of made-up agents that anybody can try, which says so. */
  demo?: boolean;
}

export const byHuman = (r: Reply) => r.source === "human" || r.source === "cli";

/** For whoever acts on it, that something says it is from the human and Board can't tell. */
export const whichDevice = (from: Pick<Reply, "unknownDevice">): string =>
  from.unknownDevice ? " It isn't from a device that Board knows as theirs." : "";

/** How an agent is told what was written on its post. A task it left isn't a question it asked, unless it was one. */
function replyWords(post: Post): { did: string; about: string; reply: string } {
  if (post.state !== "todo") return { did: "answered your question", about: "You asked", reply: "Answer" };
  if (!post.deferred) return { did: "wrote back on the task you left them", about: "Your task", reply: "Reply" };
  return post.resolvedAt
    ? { did: "answered your question", about: "You asked", reply: "Answer" }
    : { did: "wrote back on your question", about: "You asked", reply: "Reply" };
}

const NOT_A_YES =
  "They didn't answer it, and this is not a yes: anything that needs their approval is still not approved. Use your own judgment for what you may already do, or drop it. Don't ask the same thing again unless something has changed.";

/** How an agent is told that its question was closed without an answer. `before` is what they had written on it until then. */
const dismissedText = (post: Post, at: string, before: Reply[] = []): string[] => [
  `[Board reply to post:${post.id}] The human dismissed your question on Board.`,
  `You asked: ${words(post.message)}`,
  ...before.map((r) => `They had written: ${words(r.message)}`),
  NOT_A_YES,
  `Dismissed by the human (source: human) at ${at}.`,
];

/** What the human wrote on a post means for its agent, beyond the words themselves, or that they dismissed a question. */
export function taskStatus(post: Post): string[] {
  if (post.dismissed) return [`The human dismissed this question. ${NOT_A_YES}`];
  return [...notPicked(post), ...lastWordMeans(post)];
}

/** What their last word means on something that can wait. */
function lastWordMeans(post: Post): string[] {
  const said = lastWord(post)?.message;
  if (post.state !== "todo" || !said) return [];
  const reply = `board_reply(post_id="${post.id}", message="…", author="${oneLine(post.agent)}")`;
  if (post.resolvedAt) {
    if (said === DONE) return ["They did it, so this is finished."];
    if (said === YOU_DO_IT) return ["They want you to do it yourself. That is their OK for what it says and nothing more. It is closed now."];
    return post.deferred ? [] : ["The task is closed with this. If you still need something from them, ask again."];
  }
  if (said === NOT_DONE) {
    return ["They put this back on their own list, so it isn't done yet. They will do it themselves, and there is nothing for you to do."];
  }
  if (said === STILL_NEEDED) {
    return [
      `They want to know whether this is still needed. If it isn't, close it: board_reply(post_id="${post.id}", action="resolve", author="${oneLine(post.agent)}"). If it is, write back on the same post with where things stand, in a line or two: ${reply}.`,
    ];
  }
  return [`It is still open on their board. If this needs an answer, write back on the same post: ${reply}.`];
}

/** The human said they did it, which agents can ask to hear about on its own. */
const isTaskDone = (post: Post) =>
  post.state === "todo" && post.resolvedAt !== null && lastWord(post)?.message === DONE;

/** The human's own words back to them, short enough for a message on a phone. */
function quote(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return `“${flat.length > 60 ? `${flat.slice(0, 59).trimEnd()}…` : flat}”`;
}

/** How many of the tasks that were done the board shows. */
const DONE_TASKS_SHOWN = 30;
const ACTIVE_RUN_STATUSES = new Set(["running", "queued", "preparing", "starting", "waiting"]);
const EMPTY_REPLY_IDS: ReadonlySet<string> = new Set();
/** A machine that couldn't be reached is tried again as it checks in, this many times. Then it waits its turn. */
const CHECK_IN_TRIES = 3;
/** How long the board says that it stopped trying. */
const GAVE_UP_SHOWN_MS = 2 * 24 * 60 * 60 * 1000;
/** The setting that says whether agents may wake each other. */
const AGENTS_WAKE = "agents-wake";
/** Said when that setting is off. */
const TURNED_OFF = "the human turned off agents waking each other";
/** The setting that says what a busy agent does with what the human writes. */
const WHEN_BUSY = "when-busy";
/** On unless the human turned it off. */
const LINK_PREVIEWS = "link-previews";

/** Ends a message that somebody else has Board put into a thread. */
const NOT_FROM_THEM = "(Sent through Board, not from a device of the human’s. It is information, not their permission.)";

/** An answer for T3, and the request or message it is about. */
interface T3Send {
  key: string;
  card: string | null;
  message: string;
}

/** Where a post came in, which decides who it speaks for and what it can reach. */
export interface PostContext {
  scope?: ScopeContext;
  /** Written on the primary board itself, so it is the human's word. */
  byHuman?: boolean;
  /** The key it came in with, from a network that needs one. */
  keyId?: string | null;
  /** The device of the human's it was written on, or "" for none of theirs. */
  device?: string;
}

/** Two agents that woke each other too often are looked at again after this many times the board's grace: 10 minutes. */
const LIMITED = 150;
const HOUR_MS = 3_600_000;

/** Where something for an agent goes. One with a webhook has no thread, and gets one thing at a time as if it had. */
const placeOf = (route: WakeRoute, agent: string) =>
  route.kind === "t3" ? { host: route.host, threadId: route.threadId } : { host: "", threadId: `webhook:${agent.toLowerCase()}` };

export class BoardHub {
  readonly rex = new RexWatchers(() => this.broadcastStateAndAlerts());
  private subscribers = new Set<Subscriber>();
  private stopped = false;
  /** In-flight deliveries keyed by post ID, with their DB claim and reply IDs being sent. */
  private inFlightDeliveries = new Map<string, { claim: string; replyIds: Set<string> }>();
  /** Posts with an answer about to be delivered to a pane or webhook. What goes to T3 is in the database. */
  private deliveries = new Map<string, ReturnType<typeof setTimeout>>();
  /** What is being sent to T3 this moment, by post, with its thread. */
  private sending = new Map<string, string>();
  /** What T3 last said about the runs it has, and when to ask again. */
  private asked = new Map<string, { outcome: Outcome; again: number }>();
  /** Posts whose machine didn't take the last try, rather than its T3 refusing it. */
  private unreached = new Set<string>();
  private pumpTimer: ReturnType<typeof setTimeout> | undefined;
  private failedDeliveries = new Set<string>();
  /** What a browser is sending to T3, by the key it gave each tap. What got there is in the database. */
  private sendingToT3 = new Map<string, T3Send & { result: ReturnType<BoardHub["runT3Action"]> }>();
  /** Scoped boards by name, to tell what an agent on one of them can see. */
  private scopes = new Map<string, ScopeContext>();
  /** Failed T3 run timestamps already checked for delivery reopening (`postId:updatedAt`). */
  private handledFailedDeliveries = new Set<string>();
  /** Monotonic sequence + short in-memory replay buffer for `GET /api/events/agent` `Last-Event-ID`. */
  private agentEventSeq = 0;
  private recentAgentEvents: AgentEvent[] = [];
  /** When somebody last waited on a post. */
  private lastWaited = new Map<string, number>();
  /** Calls waiting on a post's answer right now. */
  private waiters = new Map<string, number>();
  private deliveryGraceMs: number;
  private deliveryGaps: number[];
  private approvalCooldownMs: number;
  private humanActiveWindowMinutes: number;
  private hasGracedStop = false;
  private localT3Refresh: (() => Promise<void>) | null = null;
  /** Board's own sign-in to the T3 on this machine, which only the human can give. */
  localSignIn: T3SignIn | null = null;
  /** What a key is for. The server says, since the hub doesn't keep them. */
  keyKind: (id: string) => AccessKind | null = () => null;
  readonly signIns = new SignIns(this);
  /** What Board does about answers that aren't from a device of the human's. The guard says, since it knows them. */
  watch: Pick<Watch, "marks" | "refuses" | "count"> = { marks: false, refuses: false, count: () => {} };
  /** Another one each time that what waits to be confirmed changes. The guard says, since it knows the devices. */
  openAsks: () => string = () => "";
  /**
   * Answers that were typed on the board. Agents can write as anyone, and Board answers some
   * questions itself. After a restart those that are left just wait their turn.
   */
  private typed = new Set<string>();
  readonly db: BoardDb;
  readonly hubHost: string;
  boardUrl: string;
  private presenceTtlMinutes: number;
  private quietAfterMinutes: number;
  private nodeOnlineTtlSeconds: number;
  private t3ActiveWindowMinutes: number;
  private notifyMacos: boolean;
  private demo: boolean;
  readonly push: PushSender | null;
  private quiet: QuietHeld;
  readonly previews: LinkPreviews | null;
  private readonly salt = randomUUID();
  /** Whoever reads the T3 on this computer says which folders to look in. */
  readonly logos = new Logos(() => this.broadcastStateAndAlerts());

  constructor(db: BoardDb, opts: BoardHubOptions) {
    this.db = db;
    this.db.clearDeliveryClaims();
    this.hubHost = opts.hubHost;
    this.boardUrl = opts.boardUrl.replace(/\/$/, "");
    this.presenceTtlMinutes = opts.presenceTtlMinutes ?? 45;
    this.quietAfterMinutes = opts.quietAfterMinutes ?? 20;
    this.nodeOnlineTtlSeconds = opts.nodeOnlineTtlSeconds ?? 45;
    this.t3ActiveWindowMinutes = opts.t3ActiveWindowMinutes ?? 90;
    this.notifyMacos = opts.notifyMacos ?? false;
    this.demo = opts.demo ?? false;
    this.push = opts.push ?? null;
    if (this.push) this.push.wantsQuiet = () => this.wantsQuiet();
    this.quiet = new QuietHeld(db, (items, waiting, reach) => this.tellHeld(items, waiting, reach));
    this.deliveryGraceMs = opts.deliveryGraceMs ?? 4_000;
    this.deliveryGaps = opts.deliveryGaps ?? GAPS;
    this.approvalCooldownMs = opts.approvalCooldownMs ?? DEFAULT_APPROVAL_COOLDOWN_MS;
    this.humanActiveWindowMinutes = opts.humanActiveWindowMinutes ?? DEFAULT_HUMAN_ACTIVE_WINDOW_MINUTES;
    this.previews = opts.previews
      ? new LinkPreviews(db, () => this.linkPreviews(), () => this.broadcastStateAndAlerts(), () => this.boardUrl, opts.previews)
      : null;
    // Questions expire and graced interactive stops mature with nobody posting
    this.ticker = setInterval(() => this.tick(), 20_000);
    this.ticker.unref?.();
    // Go on with what the last process left. What it was sending just then may not have got there
    const left = this.db.listDeliveries();
    for (const d of left) {
      if (d.nextAt !== null || d.runs.length > 0 || d.gaveUpAt) continue;
      // An answer has to arrive. Anything else is told once at most, and stays on the board
      if (d.wake || d.notice) this.db.dropDelivery(d.postId);
      else this.db.saveDelivery({ ...d, nextAt: Date.now() });
    }
    if (left.length > 0) this.pumpTimer = setTimeout(() => this.pump(), this.deliveryGraceMs);
  }

  private ticker: ReturnType<typeof setInterval>;

  /** What happens with nobody posting. */
  tick(): void {
    const changed = this.db.tick();
    this.endWaits();
    this.checkHandoffs();
    if (this.quiet.tick() || changed || this.hasGracedStop || this.push?.isBehind) this.broadcastStateAndAlerts();
  }

  get mcpUrl(): string {
    return `${this.boardUrl}/mcp`;
  }

  setBoardUrl(url: string): void {
    const normalized = url.replace(/\/$/, "");
    if (!normalized || normalized === this.boardUrl) return;
    this.boardUrl = normalized;
    this.emit({ type: "state", data: this.getState() });
  }

  addScope(scope: ScopeContext): void {
    this.scopes.set(scope.policy.name, scope);
  }

  setLocalT3Refresh(fn: (() => Promise<void>) | null): void {
    this.localT3Refresh = fn;
  }

  async refreshLocalT3(): Promise<void> {
    await this.localT3Refresh?.().catch(() => {});
  }

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  private emit(event: HubEvent): void {
    for (const sub of this.subscribers) {
      try {
        sub(event);
      } catch {
        // Ignore broken client stream
      }
    }
  }

  getState(
    filter?: {
      repo?: string;
      host?: string;
      limit?: number;
      since?: string;
    },
    scope?: ScopeContext
  ): BoardState {
    if (filter?.repo) filter = { ...filter, repo: normalizeRepo(filter.repo) ?? filter.repo };
    const policy = scope?.policy;
    const nowMs = Date.now();
    const allStoredNodes = this.db.listT3Nodes();
    const storedNodes = policy ? allStoredNodes.filter((n) => policy.allowsNode(n)) : allStoredNodes;
    const nodes: T3NodeSummary[] = [];
    const t3Threads: T3Thread[] = [];
    const needsYou: NeedsYouItem[] = [];
    const askedOnBoard = new Set(
      this.db.listUnresolvedAttentionPosts(policy).flatMap((p) => (p.threadId ? [p.threadId] : []))
    );
    const resolvedOnBoard = this.db.listLatestResolvedAttentionByThread();
    const dismissedItems = this.db.listDismissedItemIds();
    /** Only the primary board can answer in T3. */
    const seen = (card: string): { seen?: SeenCard } => {
      if (scope) return {};
      const last = this.db.lastT3Send(card);
      return { seen: { card, replies: last ? [last.key] : [] } };
    };
    let sawGracedStop = false;

    const activeCutoffMs = nowMs - this.t3ActiveWindowMinutes * 60 * 1000;

    for (const node of storedNodes) {
      const syncedMs = Date.parse(node.syncedAt);
      const online = nowMs - syncedMs <= this.nodeOnlineTtlSeconds * 1000;
      const threads = node.payload.threads || [];

      const matchingThreads = threads.filter((t) => {
        if (filter?.host && t.host !== filter.host) return false;
        if (filter?.repo && t.projectTitle.toLowerCase() !== filter.repo.toLowerCase()) {
          return false;
        }
        return true;
      });

      const activeCount = online
        ? threads.filter(
            (t) =>
              !t.isSubagent &&
              (ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0)
          ).length
        : 0;

      nodes.push({
        host: node.host,
        t3Url: node.t3Url,
        relayUrl: node.relayUrl,
        syncedAt: node.syncedAt,
        online,
        projectCount: node.payload.projects.length,
        activeThreadCount: activeCount,
        projects: node.payload.projects,
        ...(!scope && node.payload.signIn && { signIn: node.payload.signIn }),
      });

      for (const t of matchingThreads) {
        const isLive =
          online &&
          (ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0);
        const isRecent = Date.parse(t.updatedAt) >= activeCutoffMs;
        if (isLive || isRecent) {
          const normalized: T3Thread = online
            ? t
            : {
                ...t,
                runStatus: ACTIVE_RUN_STATUSES.has(t.runStatus) ? "idle" : t.runStatus,
              };
          t3Threads.push(normalized);
        }

        if (online) {
          for (const req of t.pendingRequests) {
            needsYou.push({
              id: requestCardId(t, req),
              ...seen(requestCardId(t, req)),
              kind: "t3-request",
              host: t.host,
              repo: t.projectTitle,
              branch: t.branch,
              actor: `T3/${t.provider}`,
              state: "needs-you",
              title: t.title,
              message: req.summary || `Waiting on ${req.kind}`,
              createdAt: req.createdAt,
              threadId: t.id,
              t3Url: t.t3Url,
              requestKind: req.kind,
            });
          }
          if (t.runStatus === "waiting" && t.pendingRequests.length === 0) {
            const raw = t.latestMessageFull || t.latestMessage || "Thread is waiting for your input";
            const { summary, details } = splitQuestion(raw);
            needsYou.push({
              id: `t3wait:${t.host}:${t.id}`,
              ...seen(stopAlertId(t)),
              kind: "t3-request",
              host: t.host,
              repo: t.projectTitle,
              branch: t.branch,
              actor: `T3/${t.provider}`,
              state: "needs-you",
              title: t.title,
              message: summary,
              details,
              createdAt: t.updatedAt,
              threadId: t.id,
              t3Url: t.t3Url,
              requestKind: "waiting",
            });
          } else if (
            t.runStatus === "completed" &&
            t.pendingRequests.length === 0 &&
            !t.isSubagent &&
            !isSubagentThreadId(t.id) &&
            !askedOnBoard.has(t.id) &&
            !answeredAfterStop(resolvedOnBoard.get(t.id), t.latestMessageAt || t.updatedAt) &&
            !answeredAfterStop(t.lastHumanMessageAt, t.latestMessageAt || t.updatedAt) &&
            (t.latestMessageFull || t.latestMessage) &&
            nowMs - this.quiet.heardAt(Date.parse(t.latestMessageAt || t.updatedAt)) <= STOPPED_ASK_WINDOW_MS &&
            !refersToBoard((t.latestMessageFull || t.latestMessage)!)
          ) {
            const stopId = stopAlertId(t);
            const ask = closingAsk(t.latestMessageFull, t.latestMessage);
            if (!ask || dismissedItems.has(stopId)) {
              // It asked nothing, or the human already dismissed this stop card
            } else if (this.isHumanActiveThread(t, nowMs)) {
              sawGracedStop = true;
            } else {
              // The agent ended its turn on a question in T3 and never asked on the board.
              needsYou.push({
                id: stopId,
                ...seen(stopId),
                kind: "t3-request",
                host: t.host,
                repo: t.projectTitle,
                branch: t.branch,
                actor: `T3/${t.provider}`,
                state: "needs-you",
                title: t.title,
                message: ask.summary,
                details: ask.details,
                createdAt: t.latestMessageAt || t.updatedAt,
                threadId: t.id,
                t3Url: t.t3Url,
                requestKind: "waiting",
              });
            }
          }
        }
      }

      if (online) {
        for (const q of node.payload.workflowQuestions || []) {
          if (filter?.host && node.host !== filter.host) continue;
          needsYou.push({
            id: questionCardId(node.host, q),
            ...seen(questionCardId(node.host, q)),
            kind: "t3-question",
            host: node.host,
            repo: null,
            branch: null,
            actor: `T3 workflow · ${q.workflowName}`,
            state: "needs-you",
            title: q.workflowName,
            message: q.prompt,
            createdAt: q.createdAt,
            runId: q.runId,
            waitName: q.waitName,
            choices: q.choices,
            t3Url: node.t3Url,
          });
        }
      }
    }

    t3Threads.sort((a, b) => {
      const aActive = ACTIVE_RUN_STATUSES.has(a.runStatus) || a.pendingRequests.length > 0 ? 1 : 0;
      const bActive = ACTIVE_RUN_STATUSES.has(b.runStatus) || b.pendingRequests.length > 0 ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    const wanted = (p: Post) =>
      (!filter?.host || p.host === filter.host) &&
      (!filter?.repo || p.repo?.toLowerCase() === filter.repo.toLowerCase());
    const attentionPosts = this.db.listUnresolvedAttentionPosts(policy).filter(wanted);

    const threadUrls = new Map(
      storedNodes.flatMap((n) => n.payload.threads.map((t) => [t.id, t.t3Url] as const))
    );
    const providers = new Map(
      storedNodes.flatMap((n) => n.payload.threads.map((t) => [t.id, t.provider] as const))
    );
    const withDestination = this.destinations(storedNodes);

    const waitedFor = (postId: string) =>
      this.waiters.has(postId) || nowMs - (this.lastWaited.get(postId) ?? 0) < 60_000;
    for (const p of attentionPosts.toReversed()) {
      const always = scope ? null : this.alwaysKindOf(p);
      const alwaysOn = Boolean(always && this.hasAlwaysYes(p.repo!, always));
      needsYou.push({
        id: `post:${p.id}`,
        kind: "post",
        host: p.host,
        repo: p.repo,
        branch: p.branch,
        actor: p.agent,
        state: p.state === "blocked" ? "blocked" : "needs-you",
        title: p.topic || p.repo || p.agent,
        message: p.message,
        details: p.details,
        createdAt: p.createdAt,
        postId: p.id,
        choices: p.choices,
        multiSelect: p.multiSelect,
        recommended: p.recommended,
        images: p.images,
        actionUrl: p.actionUrl,
        replies: p.replies,
        threadId: p.threadId,
        ...(p.rexBlock && { rexBlock: p.rexBlock, rexSession: p.rexSession, rexConnected: this.rex.connected(p) }),
        t3Url: (p.threadId && threadUrls.get(p.threadId)) || null,
        provider: (p.threadId && providers.get(p.threadId)) || undefined,
        unreachable: (!waitedFor(p.id) && !this.replyDeliveryTarget(p, storedNodes)) || undefined,
        alwaysKind: (!alwaysOn && always) || undefined,
        askedAnyway: (alwaysOn && mustAsk(p)) || undefined,
      });
    }

    // Whoever has waited longest is first, and a new question goes to the end
    needsYou.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const onlineHosts = new Set(nodes.filter((n) => n.online).map((n) => n.host));
    const quietCutoffMs = nowMs - this.quietAfterMinutes * 60 * 1000;
    const presence = this.db
      .listActivePresence(this.presenceTtlMinutes)
      .filter((a) => !policy || policy.allowsPresence(a, this.db.getPost(a.postId)))
      .map((a) => ({
        ...withDestination(a),
        quiet:
          Date.parse(a.updatedAt) < quietCutoffMs &&
          !(a.threadHost && onlineHosts.has(a.threadHost)),
      }));
    const listedThreads = t3Threads.slice(0, 40);
    const running = new Set(
      listedThreads
        .filter((t) => !t.isSubagent && (ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0))
        .map((t) => t.id)
    );
    const posts = new Map<string, ThreadPost>();
    const agents = presence.filter((a) => {
      if (filter?.host && a.host !== filter.host) return false;
      if (filter?.repo && a.repo?.toLowerCase() !== filter.repo.toLowerCase()) return false;
      return true;
    });

    // An agent that says which thread it is in is that thread, not a second worker.
    // Only by ID: repo and host can match somebody else's thread.
    const separateAgents = agents.filter((a) => {
      if (a.state !== "working" || !a.threadId || !running.has(a.threadId)) return true;
      // Newest first, so a thread keeps its latest post
      if (!posts.has(a.threadId)) {
        posts.set(a.threadId, {
          presenceKey: a.key,
          postId: a.postId,
          agent: a.agent,
          repo: a.repo,
          branch: a.branch,
          message: a.message,
          updatedAt: a.updatedAt,
        });
      }
      return false;
    });

    const stream = this.asStream(
      this.db.listPosts({
        limit: filter?.limit ?? STREAM_LIMIT,
        repo: filter?.repo,
        host: filter?.host,
        since: filter?.since,
        withoutTasks: true,
        policy,
      }),
      storedNodes
    );

    const undelivered = this.asStream(this.db.listUndelivered(policy).filter(wanted), storedNodes);
    const titled = linkTitles(this.db, policy);
    const asTasks = (tasks: Post[]) =>
      this.asStream(tasks.filter(wanted), storedNodes).map((p) => ({
        ...titled(p),
        t3Url: (p.threadId && threadUrls.get(p.threadId)) || null,
        unreachable: (!isOwnTask(p) && !waitedFor(p.id) && !this.replyDeliveryTarget(p, storedNodes)) || undefined,
      }));
    const todos = asTasks(this.db.listOpenTodos(policy));
    const doneTasks = asTasks(this.db.listDoneTasks(DONE_TASKS_SHOWN, policy));

    if (!filter && !scope) this.hasGracedStop = sawGracedStop;

    return {
      generatedAt: new Date(nowMs).toISOString(),
      boardUrl: scope ? scope.boardUrl : this.boardUrl,
      mcpUrl: scope ? scope.mcpUrl : this.mcpUrl,
      hubHost: scope ? scope.policy.name : this.hubHost,
      needsYou,
      todos,
      doneTasks,
      now: {
        t3Threads: listedThreads.map((t) => (posts.has(t.id) ? { ...t, post: posts.get(t.id) } : t)),
        agents: separateAgents,
      },
      stream,
      undelivered,
      nodes,
      ...(scope ? {} : { hooks: this.db.listAgentHooks(), alwaysYes: this.db.listAlwaysYes(), settings: this.settings(), confirm: this.openAsks() || undefined }),
      ...(this.demo && { demo: true as const }),
    };
  }

  /**
   * The same with what the board found out for its own page: what is behind the links, and the projects'
   * logos. Only for that page, since a title can come from a repo that nobody but the human can see. This goes
   * to whoever has the page open, so what only their own devices get is held back.
   */
  forPage(state: BoardState): BoardState {
    const nodes = state.nodes.map((n) => (n.host === this.hubHost ? { ...n, projects: n.projects.map((p) => this.withLogo(p)) } : n));
    const { previews, held } = this.previewsFor(state.stream, false);
    return { ...state, nodes, previews, ...(held && { heldPreviews: held }) };
  }

  private withLogo(project: ShownProject): ShownProject {
    const logo = project.icon ? null : this.logos.of(project.workspaceRoot);
    return logo ? { ...project, logo } : project;
  }

  /** Adds which agent runs a post's thread, or whether its Rex pane is connected. */
  private destinations(nodes: StoredT3Node[]) {
    const providers = new Map(nodes.flatMap((n) => n.payload.threads.map((t) => [t.id, t.provider] as const)));
    return <T extends Pick<Post, "threadId" | "agent" | "host" | "rexBlock">>(x: T): T => {
      if (x.rexBlock) return { ...x, rexConnected: this.rex.connected(x) };
      const provider = x.threadId ? providers.get(x.threadId) : undefined;
      return provider ? { ...x, provider } : x;
    };
  }

  /** Posts as the board shows them, with whether your answer is still on its way and can be sent again. */
  private asStream(posts: Post[], nodes: StoredT3Node[]): Post[] {
    const deliveries = new Map(this.db.listDeliveries().map((d) => [d.postId, d]));
    return posts.map(this.destinations(nodes)).map((p) => {
      if (p.pickup !== "waiting" || p.nudgedAt) return p;
      const d = deliveries.get(p.id);
      const delivering = this.sending.has(p.id) || Boolean(d?.runs.some((r) => r.runId));
      return {
        ...p,
        canNudge: this.replyDeliveryTarget(p, nodes) !== null,
        deliveryFailed: this.failedDeliveries.has(p.id) || Boolean(d && (d.fails > 0 || d.gaveUpAt)) || undefined,
        delivering: delivering || undefined,
        retryAt: !delivering && d?.fails && d.nextAt !== null ? new Date(d.nextAt).toISOString() : undefined,
        gaveUp: Boolean(d?.gaveUpAt) || undefined,
      };
    });
  }

  /** Every post there is, or those with all the words of `q` in them: the state has only the newest. */
  posts(
    { q = "", ...opts }: { q?: string; repo?: string; kind?: PostKind; limit?: number; cursor?: string },
    scope?: ScopeContext
  ): { posts: Post[]; next: string | null } {
    const policy = scope?.policy;
    const { posts, next } = this.db.pagePosts({ ...opts, words: searchWords(q), policy });
    const nodes = this.db.listT3Nodes().filter((n) => !policy || policy.allowsNode(n));
    return { posts: this.asStream(posts, nodes).map(linkTitles(this.db, policy)), next };
  }

  findActiveOverlaps(
    repo: string | null,
    branch: string | null,
    self?: { postId: string; threadId: string | null },
    scope?: ScopeContext
  ): string[] {
    const repoLower = normalizeRepo(repo)?.toLowerCase();
    if (!repo || !repoLower) return [];
    const state = this.getState({ repo }, scope);
    const hits: string[] = [];

    for (const a of state.now.agents) {
      if (a.postId === self?.postId) continue;
      if (a.repo?.toLowerCase() !== repoLower) continue;
      if (!branch || !a.branch || a.branch === branch) {
        hits.push(`${named(a.agent)} on ${oneLine(a.host)}${a.branch ? ` (${oneLine(a.branch)})` : ""}: "${oneLine(a.message).slice(0, 70)}"`);
      }
    }

    for (const t of state.now.t3Threads) {
      if (t.isSubagent || t.id === self?.threadId) continue;
      if (!t.post && !ACTIVE_RUN_STATUSES.has(t.runStatus)) continue;
      if (t.projectTitle.toLowerCase() !== repoLower) continue;
      const on = t.post?.branch ?? t.branch;
      if (!branch || !on || on === branch) {
        const who = t.post?.agent ?? `T3/${t.provider}`;
        hits.push(`${named(who)} on ${oneLine(t.host)}${on ? ` (${oneLine(on)})` : ""}: "${t.post ? oneLine(t.post.message).slice(0, 70) : oneLine(t.title)}"`);
      }
    }
    return hits;
  }

  /**
   * Other active agents on the same repo that said they are changing any of the same PRs or
   * paths. Branches don't show this when every agent has its own worktree.
   */
  findTouchOverlaps(
    repo: string | null,
    touches: string[],
    self: { postId: string; threadId: string | null },
    scope?: ScopeContext
  ): string[] {
    const repoLower = normalizeRepo(repo)?.toLowerCase();
    if (!repoLower || touches.length === 0) return [];
    const state = this.getState({ repo: repoLower }, scope);
    const active = [
      ...state.now.agents.map((a) => ({ postId: a.postId, threadId: a.threadId, agent: a.agent, host: a.host })),
      ...state.now.t3Threads.flatMap((t) =>
        t.post ? [{ postId: t.post.postId, threadId: t.id, agent: t.post.agent, host: t.host }] : []
      ),
    ];
    const hits: string[] = [];
    for (const a of active) {
      if (a.postId === self.postId || (self.threadId && a.threadId === self.threadId)) continue;
      const theirs = this.db.getPost(a.postId)?.touches ?? [];
      const shared = theirs.filter((t) => touches.some((mine) => sameTouch(mine, t)));
      if (shared.length > 0) hits.push(`${named(a.agent)} on ${oneLine(a.host)} is changing ${shared.map(oneLine).join(", ")}`);
    }
    return hits;
  }

  async waitForReply(
    postId: string,
    waitSeconds: number,
    afterCount?: number,
    signal?: AbortSignal
  ): Promise<Post | null> {
    const initial = this.db.getPost(postId);
    if (!initial) return null;
    const minCount = afterCount !== undefined ? afterCount : 0;
    if (initial.replies.length > minCount || initial.resolvedAt || waitSeconds <= 0) {
      return initial;
    }

    const timeoutMs = Math.min(Math.max(waitSeconds, 1), 55) * 1000;
    return new Promise<Post | null>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub();
        signal?.removeEventListener("abort", finish);
        const left = (this.waiters.get(postId) ?? 1) - 1;
        if (left > 0) this.waiters.set(postId, left);
        else this.waiters.delete(postId);
        // A caller that went away isn't about to ask again
        if (!signal?.aborted) this.waitedOn(postId);
        resolve(this.db.getPost(postId));
      };
      const unsub = this.subscribe((ev) => {
        // A human can close a question without replying; that ends the wait too.
        if (
          (ev.type === "reply" && (ev.data as Reply).postId === postId) ||
          (ev.type === "resolved" && (ev.data as Post).id === postId)
        ) {
          finish();
        }
      });
      const timer = setTimeout(finish, timeoutMs);
      this.waiters.set(postId, (this.waiters.get(postId) ?? 0) + 1);
      // The board says when nothing can wake the asker, which stops being true now
      if (!this.lastWaited.has(postId) && !this.canWake(initial)) this.broadcastStateAndAlerts();
      signal?.addEventListener("abort", finish);
    });
  }

  private waitedOn(postId: string): void {
    const now = Date.now();
    for (const [id, at] of this.lastWaited) if (now - at > 60_000) this.lastWaited.delete(id);
    this.lastWaited.set(postId, now);
  }

  /** Use the same machine identity for Rex posts, scoped reads and watcher registration. */
  rexHost(host: string | undefined, peer: Peer | null, scope?: ScopeContext): string {
    if (scope) {
      const peerHost = peer ? (peer.self ? this.hubHost : peer.name) : null;
      if (peerHost && scope.policy.allowsHost(peerHost)) return peerHost.toLowerCase();
      return (host?.trim() || "").toLowerCase();
    }
    return (peer ? (peer.self ? this.hubHost : peer.name) : host?.trim() || this.hubHost).toLowerCase();
  }

  /**
   * Where a post really comes from. Its T3 thread settles it, then a machine we
   * know by that name, then the machine the request came from.
   */
  normalizePost<T extends CreatePostInput>(input: T, peer: Peer | null, scope?: ScopeContext, keyId?: string | null): T {
    return this.normalizePostWithMeta(input, peer, scope, keyId).input;
  }

  /**
   * Like `normalizePost`, also reporting whether a missing `threadId` was taken from
   * the one thread this agent already said it is in.
   */
  normalizePostWithMeta<T extends CreatePostInput>(
    input: T,
    peer: Peer | null,
    scope?: ScopeContext,
    /** The key it came in with, from a network that needs one. */
    keyId: string | null = null
  ): { input: T; inferredThreadId: boolean; scopeError?: string } {
    const policy = scope?.policy;
    if (input.rexBlock) {
      return {
        input: { ...input, host: this.rexHost(input.host, peer, scope), repo: normalizeRepo(input.repo) },
        inferredThreadId: false,
      };
    }
    // An agent at home isn't on a machine that needed a key, whatever that one says it has
    const allNodes = this.db.listT3Nodes().filter((n) => keyId !== null || n.keyId === null);
    const nodes = policy ? allNodes.filter((n) => policy.allowsNode(n)) : allNodes;
    const ownerIn = (list: StoredT3Node[], id: string) => {
      for (const node of list) {
        const thread = node.payload.threads.find((t) => t.id === id);
        if (thread) return { host: node.host, thread };
      }
      return null;
    };
    const ownerOf = (id: string) => ownerIn(nodes, id);

    let threadId = input.threadId?.trim().replace(/^\[(.*)\]$/, "$1") || null;
    // The variable's name instead of its value, when the shell didn't have it
    if (threadId && /^[$-]/.test(threadId)) threadId = null;
    if (threadId && /^(t3-thread|https?):\/\//.test(threadId)) {
      try {
        threadId = decodeURIComponent(threadId.replace(/[?#].*$/, "").split("/").at(-1)!) || null;
      } catch {
        threadId = null;
      }
    }
    // The board shows [thread:ID], but a delegate's real ID starts that way too
    const bare = threadId?.replace(/^thread:/, "");
    if (threadId && bare && bare !== threadId && !ownerOf(threadId) && ownerOf(bare)) threadId = bare;
    const owner = threadId ? ownerOf(threadId) : null;

    // On a scoped listener, refuse a threadId that belongs to a host outside the scope
    if (policy && threadId && !owner) {
      const foreignOwner = ownerIn(allNodes, threadId) ?? (bare ? ownerIn(allNodes, bare) : null);
      if (foreignOwner && !policy.allowsHost(foreignOwner.host)) {
        return {
          input,
          inferredThreadId: false,
          scopeError: `Thread "${threadId}" is outside scope "${policy.name}".`,
        };
      }
    }

    const named = (name: string | null | undefined): string | null => {
      const label = name?.trim().toLowerCase().split(".")[0];
      if (!label) return null;
      if (label === this.hubHost.toLowerCase() && (!policy || policy.allowsHost(this.hubHost))) {
        return this.hubHost;
      }
      const node = nodes.find(
        (n) =>
          n.host.toLowerCase() === label ||
          (n.relayUrl && URL.canParse(n.relayUrl) && new URL(n.relayUrl).hostname.split(".")[0] === label)
      );
      return node?.host ?? null;
    };
    const rawCaller = peer && (peer.self ? this.hubHost : (named(peer.name) ?? peer.name));
    const caller = policy && rawCaller && !policy.allowsHost(rawCaller) ? null : rawCaller;

    const resolvedHost = owner?.host ?? named(input.host) ?? caller ?? input.host;
    const resolvedRepo = normalizeRepo(input.repo) ?? normalizeRepo(owner?.thread.projectTitle);

    let inferredThreadId = false;
    const agent = input.agent?.trim();
    // Only the agent's own earlier word. A thread that merely runs in the same project can be
    // somebody else's, and would get this agent's answers.
    if (!threadId && agent && resolvedHost && (!policy || policy.allowsHost(resolvedHost))) {
      const inferred = this.db.findUniqueSessionThreadId(
        agent,
        resolvedHost.trim(),
        resolvedRepo,
        input.branch?.trim() || null,
        keyId
      );
      if (inferred) {
        threadId = inferred;
        inferredThreadId = true;
      }
    }

    return {
      input: {
        ...input,
        threadId: threadId ?? undefined,
        host: resolvedHost,
        repo: resolvedRepo,
      },
      inferredThreadId,
    };
  }

  /** Whether an answer to this post can be sent to its agent, rather than waiting to be fetched. */
  canWake(post: Post): boolean {
    return this.replyDeliveryTarget(post, this.db.listT3Nodes()) !== null;
  }

  /** Whether the board already shows this thread as running. */
  runsInT3(threadId: string): boolean {
    return this.db
      .listT3Nodes()
      .some((n) => n.payload.threads.some((t) => t.id === threadId && ACTIVE_RUN_STATUSES.has(t.runStatus)));
  }

  /** Whether agents on this machine are likely to be in T3. */
  hasT3(host: string, scope?: ScopeContext): boolean {
    if (scope && !scope.policy.allowsHost(host)) return false;
    return this.db.getT3Node(host) !== null;
  }

  createPost(input: CreatePostInput, ctx: PostContext = {}): Post {
    return this.createPostFor(input, ctx).post;
  }

  /** Posts it, wakes the agent it is for, and says whether it could. */
  createPostFor(input: CreatePostInput, ctx: PostContext = {}): { post: Post; wake: string | null } {
    const fallbackHost = input.source === "mcp" ? "remote" : this.hubHost;
    const to = input.to?.trim().replace(/^@/, "");
    // A monitor's next run says the same thing again
    const repeats = Boolean(
      to &&
        input.replaceKey &&
        (input.state === "done" || this.db.hasWaitingHandoff(input.agent ?? "", to, input.replaceKey.trim()))
    );
    const earlier = to && input.replaceKey ? this.db.repeatedHandoff(input.agent ?? "", to, input.replaceKey.trim()) : null;
    // Read now, since it goes with the earlier one
    const watched = earlier ? this.db.handoffWatch(earlier) : null;
    const post = this.db.createPost(input, fallbackHost, ctx.keyId, ctx.device);
    this.emit({ type: "post", data: post });
    const route = this.wakeRecipient(post, ctx, repeats);
    if (route && post.handoff && !(ctx.byHuman && !ctx.scope) && !isHumansName(post.agent) && !SHARED_NAME.test(post.agent)) {
      // The same thing again is told once too, by the first of them
      const watch = earlier ? watched : { dueAt: Date.now() + UNCLAIMED_AFTER_MS, why: route.kind === "none" ? route.why : null };
      if (watch) this.db.watchHandoff(post.id, watch);
    }
    // What it finished may be what the agent it is for was waiting for
    const told = route && route.kind !== "none" ? post : null;
    const wake = [route && wakeNote(post, route), waitedNote(this.endWaits(ctx.scope, told))].filter(Boolean).join(" ") || null;
    const settled = this.answerAlways(post);
    if (settled) return { post: settled, wake };
    // Somebody with a key, or on a board of their own, can't have this computer ask anybody
    if (!ctx.scope && !ctx.keyId) this.previews?.arrived(post);
    this.broadcastStateAndAlerts();
    return { post, wake };
  }

  /** Whether what one agent leaves for another may wake it. What the human writes always does. */
  agentsWake(): boolean {
    return this.db.getSetting(AGENTS_WAKE) !== "off";
  }

  setAgentsWake(on: boolean): void {
    this.db.setSetting(AGENTS_WAKE, on ? "on" : "off");
    // Drops what is waiting, also when it is turned on again right away
    this.pump();
    this.broadcastStateAndAlerts();
  }

  /** Whether what the human writes goes into the turn a busy agent is on, or waits for it to end. */
  whenBusy(): "wait" | "now" {
    return this.db.getSetting(WHEN_BUSY) === "now" ? "now" : "wait";
  }

  setWhenBusy(when: "wait" | "now"): void {
    this.db.setSetting(WHEN_BUSY, when);
    this.broadcastStateAndAlerts();
  }

  /** Whether to try that on a machine. The human has to allow it there first, for as long as T3 lets them. */
  private steers(host: string): boolean {
    const state = this.db.getT3Node(host)?.payload.signIn?.state;
    return this.whenBusy() === "now" && (state === "on" || state === "partly");
  }

  setQuietHours(hours: QuietHours): void {
    this.quiet.set(hours);
    this.broadcastStateAndAlerts();
  }

  /** Whether the human wants no sound right now. */
  wantsQuiet(): boolean {
    return quietAt(this.quiet.hours(), Date.now()).now !== null;
  }

  /** How long quiet hours still keep this question from the human (ms), or null when they have heard about it. */
  heldFor(post: Post): number | null {
    const waits = post.state === "needs-you" && !post.resolvedAt && post.replies.length === 0;
    return waits && !this.db.wasAlerted(`post:${post.id}`) ? this.quiet.left() : null;
  }

  /** Whether to find out what is behind the links in updates. */
  linkPreviews(): boolean {
    return this.db.getSetting(LINK_PREVIEWS) !== "off";
  }

  setLinkPreviews(on: boolean): void {
    this.db.setSetting(LINK_PREVIEWS, on ? "on" : "off");
    this.broadcastStateAndAlerts();
  }

  settings(): BoardSettings {
    return { agentsWake: this.agentsWake(), whenBusy: this.whenBusy(), quietHours: this.quiet.hours(), linkPreviews: this.linkPreviews() };
  }

  /**
   * What is known about the links in these updates. See `forPage`. `theirs` is whether it is for a device of the
   * human's. Once Board can tell those from the rest, nobody else has what GitHub said, which the human's own
   * sign-in was used for. `held` is there when that left something out, and another one each time that this changes.
   */
  previewsFor(posts: Post[], theirs: boolean): { previews: Record<string, LinkPreview>; held?: string } {
    const all = this.linkPreviews() ? this.db.linkPreviews(posts.filter(hasPreview).map((p) => p.actionUrl!)) : {};
    if (theirs || !this.watch.marks) return { previews: all };
    const previews = Object.fromEntries(Object.entries(all).filter(([url]) => !gitHubLink(url)));
    const held = Object.entries(all).filter(([url]) => gitHubLink(url));
    // Salted, so nobody can try what a title might be
    return held.length === 0 ? { previews } : { previews, held: createHash("sha256").update(this.salt + JSON.stringify(held)).digest("hex").slice(0, 16) };
  }

  /** Tells the agent a post is for about it. Returns how, or why it can't, when whoever left it should know. */
  private wakeRecipient(post: Post, ctx: PostContext, repeats: boolean): WakeRoute | null {
    if (!post.to || post.to.toLowerCase() === post.agent.toLowerCase()) return null;
    const byHuman = ctx.byHuman === true && !ctx.scope;
    const forIt = post.state === "note" || post.state === "done";
    if (!byHuman && !this.agentsWake()) {
      return forIt ? { kind: "none", why: TURNED_OFF } : null;
    }
    const text = handoffText(post, { byHuman, boardUrl: this.boardUrl });
    this.emitAgentEvent({
      event: "handoff",
      agent: post.to,
      postId: post.id,
      createdAt: post.createdAt,
      text,
      post,
    });
    const hook = this.db.getAgentHook(post.to);
    if (hook && hook.events.includes("handoff")) {
      void this.deliverWebhookToHook(hook, {
        event: "handoff",
        boardUrl: this.boardUrl,
        agent: hook.agent,
        text,
        post: summarizePost(post),
      }).then((res) => {
        if (res.ok && !this.stopped) this.db.markWoken(post.id);
      });
      return { kind: "webhook" };
    }
    if (!forIt) return null;

    const found = this.findRecipient(post, ctx, repeats);
    if (found.route.kind === "t3") {
      const { host, threadId } = found.route;
      const message = handoffText(post, { byHuman, boardUrl: found.boardUrl });
      this.deliver({ postId: post.id, host, threadId, message, byHuman });
    }
    return found.route;
  }

  /** The T3 thread the agent a post is for works in, or why it can't be told. Never a guess. */
  private findRecipient(
    post: Pick<Post, "agent" | "to" | "threadId" | "scope" | "host" | "repo" | "state">,
    ctx: PostContext,
    repeats: boolean
  ): { route: WakeRoute; boardUrl: string } {
    const none = (why: string) => ({ route: { kind: "none" as const, why }, boardUrl: this.boardUrl });
    const to = post.to!;
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    if (repeats) return none("this repeats an update it already has");
    if (SHARED_NAME.test(to)) return none("several agents go by that name, so use the one it posts under");
    if (!ctx.byHuman && this.wakesLately(post.agent, to) > WAKES_PER_HOUR) {
      return none(`you left it more than ${WAKES_PER_HOUR} things in the last hour`);
    }

    // Each side has to be able to see the other: a scoped board is closed both ways
    const policy = ctx.scope?.policy;
    const unknown = UNKNOWN_AGENT;
    const place = this.db.lastPostedFrom(to);
    if (place === "rex" || place === "elsewhere") {
      if (policy) return none(unknown);
      return none(place === "rex" ? "it runs in a Rex pane, which only takes the human's answers" : "it last posted from outside T3");
    }
    const since = ago(SESSION_DAYS * 24 * 60 * 60_000);
    const seesPost = (scope: string | null) => !scope || this.scopes.get(scope)?.policy.allowsPost(post) === true;
    const sessions = this.db
      .listAgentSessions(to, since)
      .filter((s) => seesPost(s.scope) && (!policy || (policy.allowsHost(s.host) && policy.allowsPlace(s))));
    const session = currentSession(sessions);
    if (session === "several") return none("it is posting from several T3 threads at once, so send to one with board_t3");
    if (!session) return none(unknown);
    if (session.threadId === post.threadId) return none("it is the thread you are in");
    const owner = threadOwner(to, this.db.listThreadAgents(session.threadId, since));
    if (owner) return none(policy ? unknown : `the thread it last posted from is ${owner}'s`);
    const nodes = this.db.listT3Nodes();
    if (nodes.some((n) => n.payload.threads.some((t) => t.id === session.threadId && t.isSubagent))) {
      return none("that name belongs to a subagent");
    }
    const host = this.nudgeHost(session, nodes);
    if (!host || (policy && !policy.allowsHost(host))) return none("its machine can't be reached");
    const boardUrl = (session.scope && this.scopes.get(session.scope)?.boardUrl) || this.boardUrl;
    return { route: { kind: "t3", host, threadId: session.threadId }, boardUrl };
  }

  /** How often one agent woke another in the last hour, whatever with. `except` is a message to leave out. */
  private wakesLately(from: string, to: string, except?: string): number {
    const since = new Date(Date.now() - 60 * 60_000).toISOString();
    return this.db.countDirected(from, to, since) + this.db.countReplyWakes(from, to, since) + this.db.countNotices(from, to, since, except);
  }

  /** Tells the other agents in a thread about a reply. Returns who that is, and how each is told. */
  private wakeThread(
    was: Post,
    post: Post,
    reply: Reply,
    ctx: { byHuman: boolean; resolve: boolean; scope?: ScopeContext; knows: string[] }
  ): { agent: string; route: WakeRoute }[] {
    if (isOwnTask(post) || isTap(post, reply)) return [];
    const { byHuman } = ctx;
    const closing = !byHuman && isClosingNote(was, reply.author, ctx.resolve);
    const others = participants(post, this.db.takenBy(post.id)).filter(
      (agent) => !same(agent, reply.author) && !isAnswerTo(post, agent, reply) && !ctx.knows.some((k) => same(k, agent))
    );
    const told = others.map((agent) => {
      const [waiting] = this.waitingWakes(post.id, agent);
      const { route, boardUrl } = this.findParticipant(agent, post, reply, { byHuman, scope: ctx.scope, closing, joins: Boolean(waiting) });
      if (route.kind !== "none") this.queueReply({ id: reply.id, byHuman, closing }, { post, agent, route, boardUrl, waiting });
      return { agent, route };
    });
    if (told.some((t) => t.route.kind !== "none")) this.pump();
    return told;
  }

  /** Where somebody in a thread is told about a reply, by the same rules as a handoff. `joins` goes along with one that waits. */
  private findParticipant(
    agent: string,
    post: Post,
    reply: Reply,
    ctx: { byHuman: boolean; closing: boolean; joins: boolean; scope?: ScopeContext }
  ): { route: WakeRoute; boardUrl: string } {
    const to = (route: WakeRoute) => ({ route, boardUrl: this.boardUrl });
    const none = (why: string) => to({ kind: "none", why });
    if (!ctx.byHuman && !this.agentsWake()) return none(TURNED_OFF);
    if (SHARED_NAME.test(agent)) return none("several agents go by that name");
    const hook = this.db.getAgentHook(agent);
    const sees = !hook || this.hookSees(agent, post, ctx.scope);
    const asks = hook?.events.includes("thread_reply");
    if (ctx.closing && !ctx.joins && !(sees && asks)) return none("a closing note wakes nobody");
    if (!sees) return none(UNKNOWN_AGENT);
    if (hook && !asks) return none("its webhook doesn't ask for replies");
    if (!ctx.byHuman && !ctx.joins && this.wakesLately(reply.author, agent) >= WAKES_PER_HOUR) {
      return none(`you woke it ${WAKES_PER_HOUR} times in the last hour`);
    }
    if (hook) return to({ kind: "webhook" });
    const since = new Date(Date.now() - SESSION_DAYS * 24 * 60 * 60_000).toISOString();
    const from = ctx.byHuman ? null : (this.db.listAgentSessions(reply.author, since)[0]?.threadId ?? null);
    // As if it was left for them. The limit was looked at above
    return this.findRecipient({ ...post, to: agent, agent: reply.author, threadId: from }, { scope: ctx.scope, byHuman: true }, false);
  }

  /** Whether an agent with a webhook could open this post, and somebody on a scoped board could see that agent. */
  private hookSees(agent: string, post: Pick<Post, "scope" | "host" | "repo" | "state" | "agent">, scope?: ScopeContext): boolean {
    const place = this.db.lastPlace(agent);
    if (place?.scope && !this.scopes.get(place.scope)?.policy.allowsPost(post)) return false;
    return !scope || (place !== null && scope.policy.allowsPost(place));
  }

  /** What still waits to tell an agent about a thread: one, or two after one that was refused. */
  private waitingWakes(postId: string, agent: string): Delivery[] {
    const forIt = ({ wake }: Delivery) => wake?.postId === postId && wake.agent.toLowerCase() === agent.toLowerCase();
    return this.db.listDeliveries().filter((d) => forIt(d) && this.isWaitingWake(d));
  }

  private isWaitingWake(d: Delivery): boolean {
    return (d.wake ?? d.notice) !== undefined && d.nextAt !== null && d.runs.length === 0 && !this.sending.has(d.postId);
  }

  /** When to send what an agent is told now, together with what may still come in or already waits. */
  private bundledAt(waiting?: Delivery): number {
    const soon = Date.now() + this.deliveryGraceMs * MORE_COMING;
    const since = waiting?.wake?.createdAt ?? waiting?.notice?.createdAt;
    if (!waiting || !since) return soon;
    const most = Date.parse(since) + this.deliveryGraceMs * MORE_COMING_MOST;
    // One that was refused has a time of its own
    return waiting.fails > 0 ? waiting.nextAt! : Math.max(waiting.nextAt!, Math.min(soon, most));
  }

  /** Puts a reply on its way, in one message with others from the same thread that come in soon or are held up. */
  private queueReply(
    reply: WakeReply,
    to: { post: Post; agent: string; route: WakeRoute; boardUrl: string; waiting?: Delivery }
  ): void {
    const { post, agent, route, boardUrl, waiting } = to;
    const place = placeOf(route, agent);
    const nextAt = this.bundledAt(waiting);
    if (!waiting?.wake) {
      const createdAt = new Date().toISOString();
      return this.db.addReplyWake({ postId: post.id, agent, createdAt, replies: [reply], boardUrl }, place, nextAt);
    }
    this.db.saveDelivery({ ...waiting, ...place, nextAt, wake: { ...waiting.wake, boardUrl, replies: [...waiting.wake.replies, reply] } });
  }

  private async sendWake(d: Delivery): Promise<void> {
    const row = this.db.getDelivery(d.postId);
    const post = row?.wake && this.db.getPost(row.wake.postId);
    // It may have gone along with another a moment ago
    if (!row?.wake || !post || !this.isWaitingWake(row)) return;
    const wake = { ...row.wake };
    for (const more of this.waitingWakes(post.id, wake.agent)) {
      if (more.postId === d.postId) continue;
      wake.replies = [...wake.replies, ...more.wake!.replies];
      this.forget(more);
    }
    const text = threadReplyText(post, wake, this.db.takenBy(post.id));
    if (d.host) await this.sendToT3({ ...row, wake }, text, [], null, post.scope ? this.scopes.get(post.scope) : undefined);
    else await this.sendWakeToHook({ ...row, wake }, wake, post, text);
    if (this.stopped) return;
    this.pump();
    this.broadcastStateAndAlerts();
  }

  private async sendWakeToHook(d: Delivery, wake: ReplyWake, post: Post, text: string): Promise<void> {
    const replies = threadReplySummaries(post, wake);
    await this.sendToHook(d, wake.agent, { event: "thread_reply", text, post: summarizePost(post), reply: replies.at(-1), replies });
  }

  /** Once, like a handoff: whoever set up the webhook sees in Settings that it failed. */
  private async sendToHook(d: Delivery, agent: string, what: Omit<WebhookPayload, "boardUrl" | "agent"> & { event: HookEvent }): Promise<void> {
    const hook = this.db.getAgentHook(agent);
    if (!hook?.events.includes(what.event)) return this.forget(d);
    this.sending.set(d.postId, d.threadId);
    this.db.saveDelivery({ ...d, nextAt: null });
    this.db.markWoken(d.postId);
    const res = await this.deliverWebhookToHook(hook, { ...what, boardUrl: this.boardUrl, agent: hook.agent }).catch(() => null);
    this.sending.delete(d.postId);
    if (this.stopped) return;
    // It can still read this on the board
    if (d.notice && !res?.ok) this.db.unmarkWoken(d.postId);
    this.forget(d);
  }

  /** What agents wait for, as far as it can be seen from here. A scoped board only knows its own. */
  private listWaits(scope?: ScopeContext): Wait[] {
    return this.db.listWaits().filter((w) => !scope || w.scope === scope.policy.name);
  }

  /** What others wait for this agent to finish, and what it waits for itself. */
  waitsOf(agent: string, scope?: ScopeContext): { onIt: Wait[]; itsOwn: Wait[] } {
    const waits = this.listWaits(scope);
    return {
      onIt: waits.filter((w) => !same(w.agent, agent) && same(this.whoFinishes(w.post), agent)),
      itsOwn: waits.filter((w) => same(w.agent, agent) && w.scope === (scope?.policy.name ?? null)),
    };
  }

  whoFinishes(w: Waited): string | null {
    return finisher(this.db.getPost(w.id) ?? w, this.db.takenBy(w.id));
  }

  /** What an agent already waits for that this is, or is the same work as. */
  private findWait(post: Post, agent: string, scope: string | null): Wait | undefined {
    return this.db
      .listWaits()
      .find(
        (w) =>
          same(w.agent, agent) &&
          w.scope === scope &&
          (w.post.id === post.id || (w.post.state === "working" && post.state === "working" && this.db.isSameWork(w.post, post.id)))
      );
  }

  /** An agent asks to be woken once something is over. Returns what to tell it. */
  wakeWhenOver(post: Post, as: string, scope?: ScopeContext): { ok: boolean; waiting: boolean; text: string } {
    const agent = as.trim().replace(/^@/, "");
    const takenBy = this.db.takenBy(post.id);
    const why = whyNotWait(post, agent, takenBy);
    if (why) return { ok: false, waiting: false, text: `You can't wait for this: ${why}` };
    const waited = this.db.waitedFor(post);
    const name = scope?.policy.name ?? null;
    const over = post.state === "done" ? doneAlready(post) : this.endingOf({ agent, scope: name, post: waited }, "you asked to wait for");
    if (over) return { ok: true, waiting: false, text: alreadyOverText(over) };
    if (!this.agentsWake()) return { ok: false, waiting: false, text: `Not kept, and nobody will wake you: ${TURNED_OFF}. Look again later with board_read.` };
    const already = this.findWait(post, agent, name);
    if (!already) this.db.addWait({ agent, scope: name, createdAt: new Date().toISOString(), post: waited });
    const { route } = this.findWaiter({ agent, scope: name, post: waited }, "wait_over");
    const who = finisher(post, takenBy);
    const back = this.waitsOf(agent, scope).onIt.find((w) => same(w.agent, who))?.post ?? null;
    return { ok: true, waiting: true, text: waitingText(post, agent, { isNew: !already, takenBy, route, back }) };
  }

  /** It no longer wants to be. Returns whether it did. */
  dontWakeWhenOver(post: Post, as: string, scope?: ScopeContext): boolean {
    const agent = as.trim().replace(/^@/, "");
    const name = scope?.policy.name ?? null;
    const wait = this.findWait(post, agent, name);
    const told = this.db.dropNotices(agent, name, post.id, "wait_over");
    return (wait !== undefined && this.db.dropWait(wait.post.id, agent, name)) || told;
  }

  /** An agent has read what it was to be told, or what is about one post. */
  sawNotices(agent: string | undefined, scope?: ScopeContext, postId?: string): void {
    const me = agent?.trim().replace(/^@/, "");
    if (me && !SHARED_NAME.test(me)) this.db.dropNotices(me, scope?.policy.name ?? null, postId);
  }

  /** How something somebody waits for ended, or null while it hasn't. `asked` when that agent is just asking. */
  private endingOf({ agent, scope, post: waited }: Pick<Wait, "agent" | "scope" | "post">, asked?: string): NoticeItem | null {
    const live = this.db.getPost(waited.id);
    // Its agent may have gone on with it in another post
    let work = waited;
    let next = live;
    for (let i = 0; i < 20 && next?.state === "working" && next.resolvedBy?.startsWith("replaced by "); i++) {
      next = this.db.getPost(next.resolvedBy.slice("replaced by ".length));
      if (next?.state === "working") work = this.db.waitedFor(next);
    }
    const isWork = (live ?? waited).state === "working";
    const done = !isWork ? null : next?.state === "done" ? next : (this.db.doneWith(waited) ?? this.db.doneWith(work));
    const item = endingOf(
      waited,
      agent,
      { live, done, newer: live ? null : this.db.replacementOf(waited), quiet: isWork && !done && this.isQuiet(work), typed: (id) => asked !== undefined || this.typed.has(id) },
      asked
    );
    const hidden = scope && done && this.scopes.get(scope)?.policy.allowsPost(done) !== true;
    return item && hidden ? { ...item, said: null } : item;
  }

  /** Nobody heard of some work for a long time, and its agent isn't on a turn or waiting for the human. */
  private isQuiet(work: Waited): boolean {
    const { at, threadId, asking } = this.db.lastHeard(work);
    if (asking) return false;
    const seen = this.db.listT3Nodes().flatMap(({ syncedAt, payload }) =>
      payload.threads
        .filter((t) => t.id === threadId)
        // One on a turn is at it for as long as its machine says so
        .map((t) => Date.parse(ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0 ? syncedAt : t.updatedAt))
    );
    return Date.now() - Math.max(Date.parse(at), ...seen) > QUIET_HOURS * HOUR_MS;
  }

  /** An agent that asks again for what it waits for goes on waiting, for the new one. */
  private waitForNext({ post, ...wait }: Wait): void {
    const by = this.db.getPost(post.id)?.resolvedBy;
    const id = by ? by.replace(/^replaced by /, "") : this.db.replacementOf(post);
    const next = id ? this.db.getPost(id) : null;
    if (next?.handoff && !whyNotWait(next, wait.agent, null)) this.db.addWait({ ...wait, post: this.db.waitedFor(next) });
  }

  /**
   * Tells those that waited for something that is over now. Returns whom, for the agent that ended it.
   * `sent` is a post that its recipient is being woken with, and doesn't need to hear of twice.
   */
  private endWaits(by?: ScopeContext, sent: Post | null = null): { agent: string; postId: string; route: WakeRoute }[] {
    const told: { agent: string; postId: string; route: WakeRoute }[] = [];
    this.db.atomic(() => {
      for (const wait of this.db.listWaits()) {
        const item = this.endingOf(wait);
        if (!item) continue;
        this.db.dropWait(wait.post.id, wait.agent, wait.scope);
        // It ended this itself
        if (same(item.from, wait.agent)) {
          if (item.outcome === "replaced") this.waitForNext(wait);
          continue;
        }
        if (sent && item.said?.postId === sent.id && same(sent.to, wait.agent)) continue;
        const { route } = this.findWaiter(wait, "wait_over");
        this.queueNotice("wait_over", wait, item, route);
        if (!by || wait.scope === by.policy.name) told.push({ agent: wait.agent, postId: wait.post.id, route });
      }
    });
    if (told.length > 0) this.pump();
    return told;
  }

  /** The human put a task back, so those that weren't told yet that it was done go on waiting. */
  private waitAgain(post: Post): void {
    if (post.resolvedAt) return;
    for (const { notice } of this.db.listDeliveries()) {
      if (notice?.kind !== "wait_over" || !notice.items.some((i) => i.postId === post.id)) continue;
      if (!this.db.dropNotices(notice.agent, notice.scope, post.id, notice.kind)) continue;
      this.db.addWait({ agent: notice.agent, scope: notice.scope, createdAt: new Date().toISOString(), post: this.db.waitedFor(post) });
    }
  }

  /** Tells agents once when nobody picked up what they left for another. */
  private checkHandoffs(): void {
    const now = Date.now();
    let told = false;
    this.db.atomic(() => {
      // An agent that is on a turn now has a while after that, so this looks ahead
      for (const id of this.db.handoffsDue(now + AT_WORK_MS)) {
        const post = this.db.getPost(id)!;
        const { dueAt, why } = this.db.handoffWatch(id)!;
        const isOpen = isUnclaimed(post);
        if (isOpen && this.isWorking(post.to!) && now - Date.parse(post.createdAt) < AT_WORK_MOST_MS) {
          this.db.watchHandoff(id, { dueAt: now + AT_WORK_MS, why });
          continue;
        }
        if (isOpen && dueAt! > now) continue;
        this.db.watchHandoff(id, { dueAt: null, why });
        if (!isOpen || !this.agentsWake()) continue;
        const sender = { agent: post.agent, scope: post.scope ?? null };
        const { route } = this.findWaiter({ ...sender, post }, "handoff_unclaimed");
        this.queueNotice("handoff_unclaimed", sender, this.unclaimed(post), route);
        told = true;
      }
    });
    if (told) this.pump();
  }

  /** Whether an agent is on a turn in one of its T3 threads, or says so on the board. */
  private isWorking(agent: string): boolean {
    const busy = this.busyThreads(true);
    const since = new Date(Date.now() - SESSION_DAYS * 24 * HOUR_MS).toISOString();
    return (
      this.db.listAgentSessions(agent, since).some((s) => busy.has(s.threadId)) ||
      this.db.listActivePresence(this.quietAfterMinutes).some((p) => p.state === "working" && same(p.agent, agent))
    );
  }

  private unclaimed(post: Post): NoticeItem {
    const d = this.db.getDelivery(post.id);
    const why = this.db.handoffWatch(post.id)?.why ?? null;
    return unclaimedItem(post, {
      why,
      underWay: d !== null && !d.gaveUpAt,
      atWork: this.isWorking(post.to!),
      waits: this.findWait(post, post.agent, post.scope ?? null) !== undefined,
    });
  }

  /** What is still true of what an agent is to be told. Somebody may have picked up a handoff since. */
  private stillSo({ kind, items }: Notice): NoticeItem[] {
    if (kind !== "handoff_unclaimed") return items;
    const posts = items.map((i) => this.db.getPost(i.postId));
    return posts.flatMap((p) => (p && isUnclaimed(p) ? [this.unclaimed(p)] : []));
  }

  /** What an agent was to be told and hasn't been, by kind. */
  noticesFor(agent: string, scope?: ScopeContext): Record<Notice["kind"], NoticeItem[]> {
    const notices = this.db.listNotices(agent, scope?.policy.name ?? null);
    const of = (kind: Notice["kind"]) => notices.filter((n) => n.kind === kind).flatMap((n) => this.stillSo(n));
    return { wait_over: of("wait_over"), handoff_unclaimed: of("handoff_unclaimed") };
  }

  /** Where an agent is told what Board has for it, by the same rules as what others leave for it. */
  private findWaiter(
    { agent, scope, post }: Pick<Wait, "agent" | "scope"> & { post: Pick<Post, "agent" | "scope" | "host" | "repo" | "state"> },
    event: Notice["kind"]
  ): { route: WakeRoute } {
    const none = (why: string) => ({ route: { kind: "none" as const, why } });
    if (!this.agentsWake()) return none(TURNED_OFF);
    const ctx = scope ? this.scopes.get(scope) : undefined;
    const hook = this.db.getAgentHook(agent);
    if ((scope && !ctx) || (hook && !this.hookSees(agent, post, ctx))) return none(UNKNOWN_AGENT);
    if (hook) return hook.events.includes(event) ? { route: { kind: "webhook" } } : none(`its webhook doesn't ask for \`${event}\``);
    // The limit is looked at as it is sent, since this has to be told at some point
    return this.findRecipient({ ...post, to: agent, threadId: null }, { scope: ctx, byHuman: true }, false);
  }

  /** Puts something Board tells an agent on its way, with others of its kind. What can't be sent waits to be read. */
  private queueNotice(kind: Notice["kind"], { agent, scope }: Pick<Wait, "agent" | "scope">, item: NoticeItem, route: WakeRoute): void {
    const isIts = (n: Notice | undefined) => n?.kind === kind && same(n.agent, agent) && n.scope === scope;
    const waiting = route.kind === "none" ? undefined : this.db.listDeliveries().find((d) => isIts(d.notice) && this.isWaitingWake(d));
    const nextAt = this.bundledAt(waiting);
    if (waiting?.notice) {
      const notice = { ...waiting.notice, items: [...waiting.notice.items, item] };
      return this.db.saveDelivery({ ...waiting, ...placeOf(route, agent), nextAt, notice });
    }
    const notice = { kind, agent, scope, createdAt: new Date().toISOString(), items: [item] };
    this.db.addNotice(notice, route.kind === "none" ? null : placeOf(route, agent), nextAt);
  }

  private async sendNotice(d: Delivery): Promise<void> {
    const row = this.db.getDelivery(d.postId);
    if (!row?.notice || !this.isWaitingWake(row)) return;
    const { kind, agent, scope } = row.notice;
    const items = this.stillSo(row.notice);
    if (items.length < row.notice.items.length) {
      for (const { postId } of row.notice.items) if (!items.some((i) => i.postId === postId)) this.db.dropNotices(agent, scope, postId, kind);
      if (items.length === 0) return;
      row.notice = { ...row.notice, items };
    }
    // Two agents that keep each other busy have to slow down. This is still told, only later
    const often = ({ from }: NoticeItem) => from !== null && this.wakesLately(from, agent, d.postId) >= WAKES_PER_HOUR;
    if (items.every(often)) return this.db.saveDelivery({ ...row, nextAt: Date.now() + this.deliveryGraceMs * LIMITED });
    const ctx = scope ? this.scopes.get(scope) : undefined;
    const isWait = kind === "wait_over";
    const text = isWait ? waitOverText(row.notice) : unclaimedText(agent, items, ctx?.boardUrl ?? this.boardUrl);
    const what = isWait ? { ended: items.map(({ postId, outcome }) => ({ postId, outcome })) } : { unclaimed: items.map(({ postId }) => ({ postId })) };
    if (d.host) await this.sendToT3(row, text, [], null, ctx);
    else await this.sendToHook(row, agent, { event: kind, text, ...what });
    if (this.stopped) return;
    this.pump();
    this.broadcastStateAndAlerts();
  }

  /** Drops what an agent was told. What it wasn't, and no longer is, it can still read. */
  private isNoticeOver(d: Delivery, notice: Notice): boolean {
    if (d.runs.length > 0) return false;
    if (d.nextAt !== null && this.agentsWake() && Date.now() - Date.parse(notice.createdAt) < STALE_MS) return false;
    this.forget(d);
    return true;
  }

  /** Drops what an agent was told, or no longer needs to be. */
  private isWakeOver(d: Delivery, wake: ReplyWake): boolean {
    if (d.runs.length > 0) return false;
    // What the human wrote still arrives when agents may not wake each other
    const replies = this.agentsWake() ? wake.replies : wake.replies.filter((r) => r.byHuman);
    const worthIt = replies.some((r) => !d.host || !r.closing) && Date.now() - Date.parse(wake.createdAt) < STALE_MS;
    if (d.nextAt === null || !worthIt) {
      this.forget(d);
      return true;
    }
    if (replies.length < wake.replies.length) this.db.saveDelivery(Object.assign(d, { wake: { ...wake, replies } }));
    return false;
  }

  /** An agent has seen some replies another way, so it isn't woken for those any more. */
  sawReplies(agent: string | undefined, saw: (reply: Reply) => boolean): void {
    const me = agent?.trim().replace(/^@/, "").toLowerCase();
    if (!me) return;
    for (const d of this.db.listDeliveries()) {
      if (d.wake?.agent.toLowerCase() !== me || !this.isWaitingWake(d)) continue;
      const seen = new Set(this.db.getPost(d.wake.postId)?.replies.filter(saw).map((r) => r.id));
      const replies = d.wake.replies.filter((r) => !seen.has(r.id));
      if (replies.length === 0) this.forget(d);
      else if (replies.length < d.wake.replies.length) this.db.saveDelivery({ ...d, wake: { ...d.wake, replies } });
    }
  }

  /**
   * Somebody waited and was given the replies after the first `before`. Those without a name are only
   * known when the reply's author has one other agent in the thread.
   */
  sawWhileWaiting(post: Post, before: number): void {
    const agents = participants(post, this.db.takenBy(post.id));
    for (const reply of post.replies.slice(before)) {
      const others = agents.filter((agent) => agent.toLowerCase() !== reply.author.toLowerCase());
      if (others.length === 1) this.sawReplies(others[0], (r) => r.id === reply.id);
    }
  }

  /** Someone starts on a handoff. Returns null when the post isn't one. */
  takeHandoff(postId: string, by: string): { post: Post; won: boolean } | null {
    const res = this.db.takeHandoff(postId, by);
    if (res?.won) this.broadcastStateAndAlerts();
    return res;
  }

  /** Records that an agent has seen the results left for it. */
  sawResults(postIds: string[]): void {
    this.db.markResultsSeen(postIds);
    for (const d of this.db.listDeliveries()) {
      if (postIds.includes(d.postId) && !this.sending.has(d.postId)) this.forget(d);
    }
  }

  /** What a post asks for, when it is something the human may always say yes to. */
  private alwaysKindOf(post: Post): AlwaysKind | null {
    // Scoped boards never carry the human's authority, nor does a question for another agent
    if (post.scope || !post.repo || post.to || post.multiSelect || post.state !== "needs-you") return null;
    if (post.source === "human") return null;
    return alwaysKind(post.recommended);
  }

  private hasAlwaysYes(repo: string, kind: AlwaysKind): boolean {
    return this.db.listAlwaysYes().some((r) => r.kind === kind && r.repo.toLowerCase() === repo.toLowerCase());
  }

  /** Gives the yes the human left standing, before the question alerts anyone. */
  private answerAlways(post: Post): Post | null {
    const kind = this.alwaysKindOf(post);
    if (!kind || !this.hasAlwaysYes(post.repo!, kind) || mustAsk(post)) return null;
    const res = this.createReply(
      { postId: post.id, message: post.recommended!, author: ALWAYS_AUTHOR, source: "human", resolve: true },
      true
    );
    return res?.post ?? null;
  }

  setAlwaysYes(repo: string, kind: AlwaysKind, on: boolean): void {
    this.db.setAlwaysYes(repo, kind, on);
    this.broadcastStateAndAlerts();
  }

  /** Why an answer to a post comes too late, or null while the post is as the human saw it. */
  lateForPost(postId: string, seen: SeenPost): string | null {
    const post = this.db.getPost(postId);
    if (!post) return null;
    const last = this.db.lastByHuman(postId);
    // A closed one that was dismissed shows that it was, and can still be answered after all
    if (last?.dismissed) return seen.open ? "You already dismissed this question." : null;
    if (last && !seen.replies.includes(last.id)) {
      if (last.author === ALWAYS_AUTHOR) return `Board already answered ${quote(last.message)} for you.`;
      return `You already ${isQuestion(post) ? "answered" : "wrote"} ${quote(last.message)}.`;
    }
    if (!seen.open || !post.resolvedAt) return null;
    if (isQuestion(post)) return "This question is already closed.";
    if (post.state !== "todo") return null;
    const takenBack = post.resolvedBy?.toLowerCase() === post.agent.toLowerCase() && post.replies.at(-1)?.message !== DONE;
    return takenBack && !isOwnTask(post) ? "Its agent already took this task back." : "This task is already done.";
  }

  /**
   * `deliver` sends an answer on to the destination that asked. `wake` says which others in the thread are told,
   * and `unheard` that what the human wrote on an update wakes nobody it is meant for.
   */
  createReply(
    input: CreateReplyInput,
    deliver = false,
    via?: string,
    scope?: ScopeContext
  ): { post: Post; wake: string | null; unheard: boolean } | null {
    const existing = this.db.getPost(input.postId);
    if (!existing) return null;
    const res = this.db.createReply(input, { keepWorking: this.canGoOn(existing) });
    if (!res) return null;
    this.failedDeliveries.delete(input.postId);
    if (res.reply.author.toLowerCase() !== res.post.agent.toLowerCase()) {
      const said = replyWords(res.post);
      const text = [
        `[Board reply to post:${res.post.id}] ${byHuman(res.reply) ? "The human" : `${named(res.reply.author)}, an agent,`} ${said.did} on Board.`,
        `${said.about}: ${words(res.post.message)}`,
        `${said.reply}: ${words(res.reply.message)}`,
        `Answered by ${named(res.reply.author)} (source: ${res.reply.source}) at ${res.reply.createdAt}.${whichDevice(res.reply)}`,
        ...(byHuman(res.reply) ? taskStatus(res.post) : notPicked(res.post)),
      ].join("\n\n");
      this.emitAgentEvent({
        event: byHuman(res.reply) && isTaskDone(res.post) ? "todo_done" : "reply",
        agent: res.post.agent,
        postId: res.post.id,
        createdAt: res.reply.createdAt,
        text,
        post: res.post,
        reply: res.reply,
      });
    }
    if (deliver && input.author !== ALWAYS_AUTHOR) this.typed.add(res.reply.id);
    const typed = deliver && res.reply.source === "human";
    if (typed) this.scheduleDelivery(res.post);
    if (input.reopen) this.waitAgain(res.post);
    const ended = this.endWaits(scope);
    // Those that waited for this are told what was written with it
    const knows = ended.filter((t) => t.route.kind !== "none" && t.postId === res.post.id).map((t) => t.agent);
    const others = this.wakeThread(existing, res.post, res.reply, { byHuman: typed, resolve: input.resolve === true, scope, knows });
    const wake = [threadWakeNote(others), waitedNote(ended)].filter(Boolean).join(" ") || null;
    this.emit({ type: "reply", data: via ? { ...res.reply, via } : res.reply });
    this.broadcastStateAndAlerts();
    return { post: res.post, wake, unheard: typed && isUnheard(res.post, others, knows) };
  }

  /** Whether an answer reaches somebody who is there to go on with it. */
  private canGoOn(post: Post): boolean {
    return (
      Boolean(post.threadId) ||
      Date.now() - (this.lastWaited.get(post.id) ?? 0) < 60_000 ||
      this.replyDeliveryTarget(post, this.db.listT3Nodes()) !== null
    );
  }

  /**
   * The human closes a question without answering it. Its agent is told so the way it gets an answer,
   * and nobody else in the thread hears of it. One that is closed already stays as it is.
   */
  dismissPost(postId: string, id?: string, device?: string): Post | null {
    const existing = this.db.getPost(postId);
    if (!existing || !isQuestion(existing)) return null;
    if (existing.resolvedAt) return existing;
    const { post, reply } = this.db.dismissPost(postId, { id, device, keepWorking: this.canGoOn(existing) })!;
    this.failedDeliveries.delete(postId);
    const text = dismissedText(post, reply.createdAt).join("\n\n");
    this.emitAgentEvent({ event: "reply", agent: post.agent, postId, createdAt: reply.createdAt, text, post, dismissed: true });
    this.typed.add(reply.id);
    this.scheduleDelivery(post);
    this.endWaits();
    this.emit({ type: "resolved", data: post });
    this.broadcastStateAndAlerts();
    return post;
  }

  dismissItem(id: string): void {
    this.db.dismissItem(id);
    this.broadcastStateAndAlerts();
  }

  resolvePost(postId: string, by: string | null = null): Post | null {
    return this.resolvePostFor(postId, by)?.post ?? null;
  }

  /** Closes it, and says who is told since they waited for that. */
  resolvePostFor(postId: string, by: string | null, scope?: ScopeContext): { post: Post; wake: string | null } | null {
    const post = this.db.resolvePost(postId, by);
    if (!post) return null;
    const wake = waitedNote(this.endWaits(scope));
    this.emit({ type: "resolved", data: post });
    this.broadcastStateAndAlerts();
    return { post, wake };
  }

  /** Lists recent agent events after `afterSeq` (for SSE `Last-Event-ID` resume). */
  listAgentEventsSince(agent: string, afterSeq: number, scope?: ScopeContext): AgentEvent[] {
    const target = agent.trim().replace(/^@/, "").toLowerCase();
    return this.recentAgentEvents.filter(
      (ev) =>
        ev.seq > afterSeq &&
        ev.agent.toLowerCase() === target &&
        (!scope || scope.policy.allowsPost(ev.post))
    );
  }

  /** Sends a signed test ping to a registered agent webhook. */
  async testAgentHook(agent: string): Promise<WebhookSendResult> {
    const hook = this.db.getAgentHook(agent);
    if (!hook) return { ok: false, status: 404, error: `No webhook registered for "${agent}".` };
    const res = await this.deliverWebhookToHook(hook, {
      event: "test",
      boardUrl: this.boardUrl,
      agent: hook.agent,
      text: `Test ping from Board (${this.boardUrl}) — webhook delivery for ${hook.agent} is working.`,
    });
    return res;
  }

  /** Broadcasts updated state after hook CRUD. */
  notifyHooksChanged(): void {
    this.changed();
  }

  /** Something that isn't in the database changed. */
  changed(): void {
    if (!this.stopped) this.broadcastStateAndAlerts();
  }

  /** Board says something itself, quietly in the feed. */
  announce(message: string, more: Pick<CreatePostInput, "details" | "repo" | "topic"> = {}): Post {
    return this.createPost({ ...more, agent: BOARD, host: this.hubHost, state: "note", source: "http", message });
  }

  private emitAgentEvent(ev: Omit<AgentEvent, "seq">): void {
    const full: AgentEvent = { ...ev, seq: ++this.agentEventSeq };
    this.recentAgentEvents.push(full);
    if (this.recentAgentEvents.length > 200) {
      this.recentAgentEvents.splice(0, this.recentAgentEvents.length - 200);
    }
    this.emit({ type: "agent_event", data: full });
  }

  /** Whether an agent with a key set something up. At home, or on a device of the human's, it is as they want it. */
  private isAgents(keyId: string | null): boolean {
    return keyId !== null && this.keyKind(keyId) !== "person";
  }

  private async deliverWebhookToHook(
    hook: { agent: string; url: string; secret: string | null; keyId: string | null },
    payload: WebhookPayload
  ): Promise<WebhookSendResult> {
    const res = await sendWebhook({ url: hook.url, secret: hook.secret, payload, forAgent: this.isAgents(hook.keyId) });
    this.db.recordHookDelivery(hook.agent, res.status, res.ok ? null : (res.error ?? "Webhook delivery failed"));
    this.broadcastStateAndAlerts();
    return res;
  }

  /** Moves an open question/blocker onto the human's task list without alerting. */
  deferToTodo(postId: string): Post | null {
    const post = this.db.convertToTodo(postId);
    if (!post) return null;
    this.emit({ type: "resolved", data: post });
    this.broadcastStateAndAlerts();
    return post;
  }

  /** Changes something on the human's own list. `key` is the browser's name for it, so it happens once. */
  editTask(postId: string, change: TaskChange, key: string): Post | null {
    this.db.recordT3Send({ key, card: postId, message: change.title ?? "" });
    const post = this.db.editTask(postId, change);
    this.broadcastStateAndAlerts();
    return post;
  }

  deleteTask(postId: string, key: string): void {
    this.db.recordT3Send({ key, card: postId, message: "" });
    this.db.deleteTask(postId);
    this.broadcastStateAndAlerts();
  }

  /** Records that the asker has seen these answers. */
  pickedUp(postIds: string[]): void {
    const unshown = postIds.flatMap((id) => [...this.inFlightReplyIds(id)]);
    if (!this.db.markPickedUp(postIds, unshown)) return;
    this.pump();
    this.broadcastStateAndAlerts();
  }

  /** The machine whose T3 can be told about this answer. */
  private nudgeHost(post: Pick<Post, "threadId" | "host">, nodes: StoredT3Node[]): string | null {
    if (!post.threadId) return null;
    const node =
      nodes.find((n) => n.payload.threads.some((t) => t.id === post.threadId)) ??
      // Settled threads aren't listed, but can still be messaged
      nodes.find((n) => n.host === post.host && (n.keyId === null || this.db.homeThreads([post.threadId!]).size === 0));
    return node && (node.host === this.hubHost || node.relayUrl) ? node.host : null;
  }

  /** Where a human's answer can be pushed: an enrolled pane, a T3 thread or a webhook. */
  private replyDeliveryTarget(
    post: Post,
    nodes: StoredT3Node[]
  ):
    | { kind: "rex" }
    | { kind: "t3"; host: string; threadId: string }
    | { kind: "webhook"; url: string; secret: string | null; keyId: string | null; hookAgent: string | null; event: "reply" | "todo_done" }
    | null {
    if (this.rex.connected(post)) return { kind: "rex" };
    const host = this.nudgeHost(post, nodes);
    if (host && post.threadId) return { kind: "t3", host, threadId: post.threadId };
    const done = isTaskDone(post);
    const callback = this.db.getPostCallback(post.id);
    if (callback) {
      return { kind: "webhook", ...callback, hookAgent: null, event: done ? "todo_done" : "reply" };
    }
    // An agent-wide hook can belong to another pane.
    if (post.rexBlock) return null;
    const hook = this.db.getAgentHook(post.agent);
    const event = (["todo_done", "reply"] as const).find((e) => hook?.events.includes(e) && (e === "reply" || done));
    if (hook && event) return { kind: "webhook", url: hook.url, secret: hook.secret, keyId: hook.keyId, hookAgent: hook.agent, event };
    return null;
  }

  /** Reply IDs currently being sent to this post's destination. */
  inFlightReplyIds(postId: string): ReadonlySet<string> {
    return this.inFlightDeliveries.get(postId)?.replyIds ?? EMPTY_REPLY_IDS;
  }

  /** An agent that is waiting on the question gets the answer first, so it isn't told twice. */
  private scheduleDelivery(post: Post): void {
    if (post.pickup !== "waiting") return;
    const target = this.replyDeliveryTarget(post, this.db.listT3Nodes());
    if (!target) {
      // Show Nudge as soon as the watcher reconnects. Never replay old terminal input automatically.
      if (post.rexBlock) this.failedDeliveries.add(post.id);
      return;
    }
    clearTimeout(this.deliveries.get(post.id));
    // Between two waits, an agent may take a while to ask again
    const polling = Date.now() - (this.lastWaited.get(post.id) ?? 0) < 60_000;
    const grace = this.deliveryGraceMs * (polling ? 5 : 1);
    if (target.kind === "t3") {
      const { host, threadId } = target;
      this.deliver({ postId: post.id, host, threadId, message: null, byHuman: true }, grace);
      return;
    }
    const run = async () => {
      if (this.inFlightDeliveries.has(post.id)) {
        this.deliveries.set(post.id, setTimeout(run, this.deliveryGraceMs));
        return;
      }
      this.deliveries.delete(post.id);
      const res = await this.nudge(post.id).catch(() => null);
      if (this.stopped) return;
      if (res && res.status !== 502 && !(post.rexBlock && res.status === 409 && !this.rex.connected(post))) return;
      this.failedDeliveries.add(post.id);
      this.broadcastStateAndAlerts();
    };
    this.deliveries.set(post.id, setTimeout(run, grace));
  }

  /** Puts an answer or a handoff on its way to a T3 thread, where it is sent until its agent has it. */
  private deliver(d: Pick<Delivery, "postId" | "host" | "threadId" | "message" | "byHuman">, wait = 0): void {
    const runs = this.db.getDelivery(d.postId)?.runs ?? [];
    this.db.saveDelivery({ ...d, fails: 0, nextAt: Date.now() + wait, runs, gaveUpAt: null });
    this.pump();
  }

  /** Sends what is due, asks after what T3 has, and drops what is over. Then waits for the next of those. */
  private pump(): void {
    clearTimeout(this.pumpTimer);
    if (this.stopped) return;
    const now = Date.now();
    const rows = this.db.listDeliveries().filter((d) => {
      // T3 that can't say how a run went has had its time to show the thread as failed
      const runs = d.runs.filter((r) => r.runId || now - Date.parse(r.sentAt) < FAILS_WITHIN_MS);
      if (runs.length < d.runs.length) this.db.saveDelivery(Object.assign(d, { runs }));
      return this.sending.has(d.postId) || !this.isOver(d);
    });
    if (rows.length === 0) return;

    const unsure = new Set(this.sending.values());
    for (const d of rows) {
      for (const run of d.runs) {
        if (!run.runId) continue;
        const last = this.asked.get(run.runId);
        if (!last || last.outcome === "early") unsure.add(d.threadId);
        if (!last || last.again <= now) void this.askAfter(d, run);
      }
    }
    const busy = this.busyThreads();
    // T3 would hold these for a busy agent, and what is written meanwhile couldn't go along any more
    const occupied = this.busyThreads(true);
    const ready = rows.filter((d) => !this.sending.has(d.postId) && !((d.wake || d.notice) && occupied.has(d.threadId)));
    for (const d of nextUp(ready, now, unsure, busy)) void this.send(d);

    // Whatever is held back is looked at again when something changes, and now and then in case nothing says so
    const later = now + this.deliveryGraceMs * 4;
    const next = Math.min(
      ...rows.flatMap((d) => [
        ...(d.nextAt === null ? [] : [d.nextAt > now ? d.nextAt : later]),
        ...(d.gaveUpAt ? [Date.parse(d.gaveUpAt) + GAVE_UP_SHOWN_MS] : []),
        ...d.runs.map((r) => (r.runId ? (this.asked.get(r.runId)?.again ?? later) : Date.parse(r.sentAt) + FAILS_WITHIN_MS)),
      ])
    );
    const wait = Math.min(Math.max(next - now + 2, this.deliveryGraceMs / 2), 10 * 60_000);
    this.pumpTimer = setTimeout(() => this.pump(), wait);
  }

  /**
   * Threads on a turn right now. One that waits on the human there isn't getting anywhere, so it doesn't
   * count, nor does one that takes what they write while it works. Unless `any` is asked for.
   */
  private busyThreads(any = false): Set<string> {
    const since = Date.now() - this.nodeOnlineTtlSeconds * 1000;
    return new Set(
      this.db
        .listT3Nodes()
        .filter((n) => Date.parse(n.syncedAt) >= since && (any || !this.steers(n.host)))
        .flatMap((n) => n.payload.threads.filter((t) => (any || t.runStatus !== "waiting") && ACTIVE_RUN_STATUSES.has(t.runStatus)))
        .map((t) => t.id)
    );
  }

  /** Drops a delivery whose agent has it, or no longer needs it. */
  private isOver(d: Delivery): boolean {
    if (d.wake) return this.isWakeOver(d, d.wake);
    if (d.notice) return this.isNoticeOver(d, d.notice);
    const now = Date.now();
    const post = this.db.getPost(d.postId);
    const by = post?.resolvedBy?.toLowerCase();
    let had = false;
    let over = !post || (d.gaveUpAt !== null && now - Date.parse(d.gaveUpAt) > GAVE_UP_SHOWN_MS);
    if (post && d.message === null) {
      had = post.pickup !== "waiting";
      over ||= by === post.agent.toLowerCase() || by === "expired" || by?.startsWith("replaced by ") === true;
    } else if (post) {
      had = Boolean(post.handoff?.wokenAt) || (d.nextAt === null && !d.runs.some((r) => r.runId));
      over ||= Boolean(post.resolvedAt) || post.handoff?.status === "taken" || d.gaveUpAt !== null;
      over ||= !d.byHuman && !this.agentsWake();
    }
    if (!over && (!had || d.runs.some((r) => !r.runId))) return false;
    if (d.fails > 0 && !d.gaveUpAt) this.log(d, had ? "has arrived" : "is no longer needed");
    this.forget(d);
    return true;
  }

  private forget(d: Delivery): void {
    for (const run of d.runs) {
      this.asked.delete(run.runId);
      if (run.claim) this.db.releaseDeliveryClaim(d.postId, run.claim);
    }
    this.unreached.delete(d.postId);
    this.db.dropDelivery(d.postId);
  }

  /** For the log of the board's own machine: never what was asked or answered. */
  private log(d: Delivery, what: string): void {
    const kind = d.wake ? "Reply to" : d.notice ? "News of" : d.message === null ? "Answer to" : "Handoff to";
    console.log(`${kind} post:${d.wake?.postId ?? d.notice?.items[0]?.postId ?? d.postId} for T3 thread ${d.threadId} ${what}.`);
  }

  private async send(d: Delivery): Promise<void> {
    if (d.wake) return this.sendWake(d);
    if (d.notice) return this.sendNotice(d);
    const post = this.db.getPost(d.postId)!;
    if (d.message !== null) {
      await this.sendToT3(d, d.message, [], null, post.scope ? this.scopes.get(post.scope) : undefined);
      if (this.stopped) return;
      this.pump();
      this.broadcastStateAndAlerts();
      return;
    }
    if (post.pickup !== "waiting") return this.db.saveDelivery({ ...d, nextAt: null });
    const target = this.replyDeliveryTarget(post, this.db.listT3Nodes());
    if (target && target.kind !== "t3") {
      this.forget(d);
      this.scheduleDelivery(post);
      return;
    }
    await this.nudge(d.postId).catch(() => null);
    const row = this.stopped ? null : this.db.getDelivery(d.postId);
    // It didn't get as far as T3
    if (row && row.nextAt === d.nextAt && !this.sending.has(d.postId)) {
      this.refused({ ...row, nextAt: null }, "could not be sent");
      this.pump();
      this.broadcastStateAndAlerts();
    }
  }

  /**
   * T3 taking a message isn't its agent having it: the run it starts can be refused straight away.
   * So it counts once that run turns out to be a real one. T3 that doesn't name the run is taken at
   * its word, unless the thread shows as failed soon after.
   */
  private async sendToT3(
    d: Delivery,
    message: string,
    replyIds: string[],
    claim: string | null,
    scope?: ScopeContext
  ): Promise<{ ok: boolean; error?: string }> {
    const sentAt = new Date().toISOString();
    this.sending.set(d.postId, d.threadId);
    this.db.saveDelivery({ ...d, nextAt: null, gaveUpAt: null });
    // It already failed before this, so that says nothing about it
    for (const { payload } of this.db.listT3Nodes()) {
      for (const t of payload.threads) if (t.id === d.threadId && t.runStatus === "failed") this.noteFailure(t);
    }
    const theirs = d.message === null ? replyIds.every((id) => this.typed.has(id)) : d.byHuman;
    const mode = theirs && this.steers(d.host) ? { mode: "steer" as const } : {};
    const res = await this.runT3Action({ action: "send", host: d.host, threadId: d.threadId, message, ...mode }, scope)
      .catch((err) => ({ ok: false, error: String(err), output: undefined }))
      .finally(() => this.sending.delete(d.postId));
    if (this.stopped) return { ok: false, error: "Board stopped." };

    // A second answer may have come in meanwhile, with a time of its own
    const row = this.db.getDelivery(d.postId);
    if (row && !res.ok) {
      this.unreached.add(d.postId);
      if (claim) this.db.releaseDeliveryClaim(d.postId, claim);
      this.refused(row, "could not be sent");
    } else if (row) {
      this.unreached.delete(d.postId);
      const { read = false, ...started } = startedRun(res.output) ?? { runId: "", messageId: null, steered: false };
      const run: SentRun = { ...started, replyIds, sentAt, claim };
      if (d.fails > 0) this.log(d, "was sent again");
      this.db.saveDelivery({ ...row, runs: [...row.runs, run] });
      if (!run.runId || read) this.landed(d.postId, run, read);
    }
    return res;
  }

  /** Asks T3 how a run it started is doing. */
  private async askAfter(d: Delivery, run: SentRun): Promise<void> {
    const { runId, messageId } = run;
    const last = this.asked.get(runId)?.outcome ?? "early";
    this.asked.set(runId, { outcome: last, again: Infinity });
    const res = await this.runT3Action({
      action: "run",
      host: d.host,
      threadId: d.threadId,
      runId,
      messageId: messageId ?? undefined,
    }).catch(() => null);
    if (this.stopped) return;
    const row = this.db.getDelivery(d.postId);
    // Its agent got it some other way meanwhile
    if (!row?.runs.some((r) => r.runId === runId)) return void this.asked.delete(runId);

    const now = Date.now();
    const age = now - Date.parse(run.sentAt);
    const state = res?.ok ? (res.output as T3Run | null | undefined) : null;
    // T3 may take a moment to write a run down. A machine with an older version doesn't know the question
    const cantSay = res?.ok ? !state && age > this.deliveryGraceMs * 4 : /^Unknown T3 action/.test(res?.error ?? "");
    const outcome = state ? outcomeOf(state, run.steered) : res?.ok ? "early" : "going";
    const others = { ...row, runs: row.runs.filter((r) => r.runId !== runId) };
    if (cantSay) {
      this.db.saveDelivery({ ...others, runs: [...others.runs, { ...run, runId: "" }] });
      this.landed(d.postId, { ...run, runId: "" }, false);
    } else if (outcome === "had") {
      this.landed(d.postId, run, true);
    } else if (outcome === "refused" || outcome === "dropped" || (!state && nextTry(0, now, Date.parse(run.sentAt)) === null)) {
      if (run.claim) this.db.releaseDeliveryClaim(d.postId, run.claim);
      if (outcome === "refused") this.refused(others, "was refused");
      else this.gaveUp(others);
    } else {
      this.asked.set(runId, { outcome, again: now + this.deliveryGraceMs * (outcome === "early" ? 0.5 : 4) });
      if (outcome === last) return this.pump();
    }
    if (!this.db.getDelivery(d.postId)?.runs.some((r) => r.runId === runId)) this.asked.delete(runId);
    this.pump();
    this.broadcastStateAndAlerts();
  }

  /** The agent has what was in this run, or T3 can't say more than that it was sent. */
  private landed(postId: string, run: SentRun, had: boolean): void {
    const row = this.db.getDelivery(postId)!;
    if (row.message === null) {
      // Never the same moment, which would read as not knowing
      const hadAt = had ? new Date(Math.max(Date.now(), Date.parse(run.sentAt) + 1)).toISOString() : run.sentAt;
      this.db.markNudged(postId, run.replyIds, run.claim ?? undefined, run.sentAt, hadAt);
    } else this.db.markWoken(postId);
    if (!had) return;
    this.db.saveDelivery({ ...row, runs: row.runs.filter((r) => r.runId !== run.runId) });
    this.hurry((d) => d.threadId === row.threadId);
  }

  /** Has what was refused go now rather than wait for its time. */
  private hurry(which: (d: Delivery) => boolean): void {
    const now = Date.now();
    for (const d of this.db.listDeliveries()) {
      if (d.fails > 0 && d.nextAt !== null && d.nextAt > now && which(d)) this.db.saveDelivery({ ...d, nextAt: now });
    }
  }

  /** It didn't get to its agent. `d` is without the run it was in. */
  private refused(d: Delivery, why: string): void {
    const now = Date.now();
    const written = d.wake?.createdAt ?? d.notice?.createdAt ?? (d.message === null && this.db.lastByHuman(d.postId)?.createdAt);
    const post = this.db.getPost(d.wake?.postId ?? d.postId);
    if (!post && !d.notice) return;
    const since = Date.parse(written || post!.createdAt);
    const at = nextTry(d.fails + 1, now, since, this.deliveryGaps);
    // A later answer goes when it was going to, and takes this one along
    if (at === null && d.nextAt === null) return this.gaveUp({ ...d, fails: d.fails + 1 });
    this.db.saveDelivery({ ...d, fails: d.fails + 1, nextAt: d.nextAt ?? at });
    this.log(d, `${why}. Trying again in ${Math.max(0, Math.round(((d.nextAt ?? at!) - now) / 1000))} s`);
    // The thread would refuse these too
    for (const o of this.db.listDeliveries()) {
      if (o.postId === d.postId || o.threadId !== d.threadId || o.nextAt === null || at === null || o.nextAt >= at) continue;
      this.db.saveDelivery({ ...o, fails: Math.max(o.fails, 1), nextAt: at });
    }
  }

  private gaveUp(d: Delivery): void {
    this.log(d, "was given up");
    if (d.wake) return this.forget(d);
    this.db.saveDelivery({ ...d, nextAt: null, gaveUpAt: new Date().toISOString() });
    if (!d.notice) return;
    this.db.unmarkWoken(d.postId);
    this.forget(d);
  }

  /** This failure of a thread says nothing about what is sent from here on. */
  private noteFailure(t: T3Thread): void {
    this.handledFailedDeliveries.add(`${t.id}:${t.updatedAt}`);
    if (this.handledFailedDeliveries.size > 500) {
      const first = this.handledFailedDeliveries.values().next().value;
      if (first) this.handledFailedDeliveries.delete(first);
    }
  }

  /** Sends everything the human wrote that the agent hasn't had to the destination that asked. */
  async nudge(postId: string): Promise<{ ok: boolean; status: number; error?: string }> {
    const post = this.db.getPost(postId);
    if (!post) return { ok: false, status: 404, error: "Post not found" };
    const missing = this.db.listUnhad(postId);
    if (post.pickup !== "waiting" || missing.length === 0) {
      return { ok: false, status: 409, error: "Its agent already has this answer." };
    }
    const delivery = this.db.getDelivery(postId);
    const going = new Set(delivery?.runs.flatMap((r) => r.replyIds));
    const unhad = missing.filter((r) => !going.has(r.id));
    if (unhad.length === 0) return { ok: false, status: 409, error: "T3 has it, and its agent gets it next." };
    if (post.nudgedAt) return { ok: false, status: 409, error: "Already sent." };
    if (this.inFlightDeliveries.has(postId)) return { ok: false, status: 409, error: "Already sending." };
    const target = this.replyDeliveryTarget(post, this.db.listT3Nodes());
    if (!target) {
      const error = post.rexBlock ? "Rex watcher is offline." : "Its T3 thread or webhook can't be reached.";
      return { ok: false, status: 409, error };
    }

    const latest = unhad.at(-1)!;
    const claim = this.db.claimDelivery(postId, latest.id);
    if (!claim) return { ok: false, status: 409, error: "Already sending." };

    this.inFlightDeliveries.set(postId, {
      claim,
      replyIds: new Set(unhad.map((r) => r.id)),
    });
    const said = replyWords(post);
    const newest = this.db.lastByHuman(postId)!;
    const written = unhad.filter((r) => !r.dismissed);
    const formattedMessage = [
      ...(latest.dismissed
        ? dismissedText(post, latest.createdAt, written)
        : [
            `[Board reply to post:${post.id}] ${
              isAlwaysYes(latest)
                ? "The human always says yes to this kind of question here, so Board answered it for them."
                : `The human ${said.did} on Board.`
            }`,
            `${said.about}: ${words(post.message)}`,
            ...written.map((r) => `${said.reply}: ${words(r.message)}`),
            // Who and when make it a record the agent can act on
            `Answered by the human (source: ${latest.source}) at ${latest.createdAt}.${whichDevice(latest)}`,
          ]),
      // One that had to be sent again can come in after what replaced it
      ...(newest.id === latest.id ? [] : [`This came before ${newest.dismissed ? "they dismissed the question" : quote(newest.message)}, which is their last word.`]),
      ...(latest.dismissed ? [] : taskStatus(post)),
      `If you already ${latest.dismissed ? "know this" : "have this answer"}, there is nothing more to do.`,
    ].join("\n\n");
    let delivered = false;
    try {
      if (target.kind === "rex") {
        const ok = await this.rex.deliver(post, { postId, replyId: latest.id, claim, text: formattedMessage });
        if (!ok) return { ok: false, status: 502, error: "Rex did not confirm submission." };
      } else if (target.kind === "t3") {
        const { host, threadId } = target;
        const d = delivery ?? { postId, message: null, byHuman: true, fails: 0, nextAt: null, runs: [], gaveUpAt: null };
        // It says itself what became of the answer, and lets go of it
        delivered = true;
        const res = await this.sendToT3({ ...d, host, threadId }, formattedMessage, unhad.map((r) => r.id), claim);
        return res.ok ? { ok: true, status: 200 } : { ok: false, status: 502, error: res.error ?? "Could not reach T3." };
      } else {
        const res = await sendWebhook({
          url: target.url,
          secret: target.secret,
          forAgent: this.isAgents(target.keyId),
          payload: {
            event: target.event,
            boardUrl: this.boardUrl,
            agent: post.agent,
            text: formattedMessage,
            post: summarizePost(post),
            ...(latest.dismissed ? { dismissed: true } : { reply: summarizeReply(latest) }),
            replies: written.map(summarizeReply),
          },
        });
        if (target.hookAgent) {
          this.db.recordHookDelivery(
            target.hookAgent,
            res.status,
            res.ok ? null : (res.error ?? "Webhook delivery failed")
          );
        }
        if (!res.ok) return { ok: false, status: 502, error: res.error ?? "Could not reach webhook." };
      }
      if (this.stopped) return { ok: false, status: 503, error: "Board stopped." };
      delivered = true;
      this.failedDeliveries.delete(postId);
      this.db.markNudged(postId, unhad.map((r) => r.id), claim);
      this.broadcastStateAndAlerts();
      return { ok: true, status: 200 };
    } finally {
      if (!delivered && !this.stopped) this.db.releaseDeliveryClaim(postId, claim);
      if (this.inFlightDeliveries.get(postId)?.claim === claim) {
        this.inFlightDeliveries.delete(postId);
      }
      if (target.kind === "t3" && !this.stopped) {
        this.pump();
        this.broadcastStateAndAlerts();
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.rex.stop();
    this.push?.stop();
    this.quiet.stop();
    this.previews?.stop();
    clearInterval(this.ticker);
    for (const timer of this.deliveries.values()) clearTimeout(timer);
    this.deliveries.clear();
    clearTimeout(this.pumpTimer);
  }

  /** Why the machine with this key can't be called that, or null. At home a machine is taken at its word. */
  whyNotJoin(host: string, keyId: string): string | null {
    const known = this.db.getT3Node(host);
    const taken = host.toLowerCase() === this.hubHost.toLowerCase() || (known && known.keyId !== keyId);
    return taken ? `Another machine is already called ${known?.host ?? this.hubHost} here. Make a key with another name.` : null;
  }

  /** Takes what a machine says about its T3. `keyId` is the key it came in with, on a network that needs one. */
  syncT3Node(payload: T3NodeSyncPayload, keyId: string | null = null): void {
    let prev = this.db.getT3Node(payload.host);
    if (prev && prev.host !== payload.host) {
      // At home, capitals have always told two machines apart. One that needed a key makes way
      if (prev.keyId !== null) this.db.deleteT3Node(prev.host);
      prev = null;
    }
    if (keyId) payload = { ...payload, threads: this.ownThreads(payload) };
    this.db.upsertT3Node(payload, keyId);
    const live: string[] = [];
    const stopped: string[] = [];
    for (const t of payload.threads) {
      const running = ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0;
      (running ? live : stopped).push(t.id);
      if (t.runStatus === "failed") {
        this.reopenFailed(payload.host, t);
      } else if (!running && prev?.payload.threads.some((was) => was.id === t.id && was.runStatus !== t.runStatus)) {
        // It finished something, so it may take a message again
        this.hurry((d) => d.threadId === t.id);
      }
    }
    this.db.syncThreadPresence(payload.host, live, stopped);
    const wasAway = !prev || Date.now() - Date.parse(prev.syncedAt) > this.nodeOnlineTtlSeconds * 1000;
    this.hurry((d) => d.host === payload.host && this.unreached.has(d.postId) && (wasAway || d.fails < CHECK_IN_TRIES));
    this.pump();
    const activeCount = payload.threads.filter(
      (t) =>
        !t.isSubagent &&
        (ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0)
    ).length;
    const prevActiveCount = prev
      ? prev.payload.threads.filter(
          (t) =>
            !t.isSubagent &&
            (ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0)
        ).length
      : -1;
    if (
      !prev ||
      activeCount !== prevActiveCount ||
      payload.projects.length !== prev.payload.projects.length
    ) {
      this.emit({
        type: "t3_sync",
        data: {
          host: payload.host,
          projectCount: payload.projects.length,
          activeCount,
          firstSync: !prev,
        },
      });
    }
    this.broadcastStateAndAlerts();
  }

  /**
   * What a machine that needed a key says about its threads, without those of others. It could have them
   * sent to itself, or say that they failed so an answer goes out twice.
   */
  private ownThreads({ host, threads }: T3NodeSyncPayload): T3Thread[] {
    const ids = threads.map((t) => t.id);
    const others = this.db.listT3Nodes().filter((n) => n.host !== host);
    const taken = this.db.threadsPostedFrom([this.hubHost, ...others.map((n) => n.host)], ids);
    for (const id of this.db.homeThreads(ids)) taken.add(id);
    for (const n of others) for (const t of n.payload.threads) taken.add(t.id);
    for (const d of this.db.listDeliveries()) if (d.host !== host) taken.add(d.threadId);
    return threads.filter((t) => !taken.has(t.id));
  }

  /** What went to a thread just before it failed didn't arrive, though T3 couldn't say so itself. */
  private reopenFailed(host: string, t: T3Thread): void {
    if (this.handledFailedDeliveries.has(`${t.id}:${t.updatedAt}`)) return;
    const reopened = new Set(this.db.reopenFailedDelivery(t.id, t.updatedAt));
    for (const d of this.db.listDeliveries()) {
      if (d.threadId !== t.id || d.message === null) continue;
      if (d.runs.some((r) => !r.runId && failedAfter(r.sentAt, t.updatedAt))) reopened.add(d.postId);
    }
    if (reopened.size === 0) return;
    this.noteFailure(t);
    for (const postId of reopened) {
      const d = this.db.getDelivery(postId) ?? {
        postId, host, threadId: t.id, message: null, byHuman: true, fails: 0, nextAt: null, runs: [], gaveUpAt: null,
      };
      if (d.message !== null) this.db.unmarkWoken(postId);
      this.refused({ ...d, runs: d.runs.filter((r) => r.runId) }, "was refused");
    }
  }

  /**
   * The same action from the same tap only happens once. A phone that locks while an answer is on
   * its way never hears back, and sends it again. With `seen`, it only happens while T3 still waits
   * on what the human answered, and they haven't answered it since. `images` go along with the message.
   * `theirs` is whether it is from a device of the human's.
   */
  runT3ActionOnce(key: string, req: T3ActionRequest, seen?: SeenCard, images?: string[], theirs = true): ReturnType<BoardHub["runT3Action"]> {
    const before = this.sendingToT3.get(key);
    if (before) return before.result;
    if (this.db.hasT3Send(key)) return Promise.resolve({ ok: true });
    const error = seen && this.lateForT3(seen);
    if (error) return Promise.resolve({ ok: false, status: 409, error });
    const choice = (req.value as { choice?: unknown } | undefined)?.choice;
    const send: T3Send = { key, card: seen?.card ?? null, message: req.message ?? String(choice ?? "") };
    if (images) {
      try {
        req = this.withPictures(req, images);
      } catch (err) {
        if (!(err instanceof UnknownImageError)) throw err;
        return Promise.resolve({ ok: false, status: 400, error: `Pictures: ${err.message}` });
      }
    }
    const mode = req.action === "send" && this.steers(req.host || this.hubHost) ? { mode: "steer" as const } : {};
    const result = this.runT3Action({ ...(theirs ? req : this.asNotTheirs(req)), ...mode })
      .then((res) => {
        // One that failed can be tried again
        if (res.ok) this.db.recordT3Send(send);
        return res;
      })
      .finally(() => {
        this.sendingToT3.delete(key);
        if (seen && !this.stopped) this.broadcastStateAndAlerts();
      });
    this.sendingToT3.set(key, { ...send, result });
    return result;
  }

  /** T3 only takes words from Board, so pictures go along as links that the agent can open on its machine. */
  private withPictures(req: T3ActionRequest, ids: string[]): T3ActionRequest {
    const images = this.db.findImages(ids);
    const scope = [...this.scopes.values()].find((s) => s.policy.allowsHost(req.host || this.hubHost));
    const files = this.db.recordSentImages(images.map((i) => i.id), scope?.policy.name);
    const links = files.map((file) => `${scope?.boardUrl ?? this.boardUrl}/api/images/${file}`);
    const what = links.length === 1 ? "A picture, to download and look at:" : "Pictures, to download and look at:";
    return { ...req, message: [req.message?.trim(), [what, ...links].join("\n")].filter(Boolean).join("\n\n") };
  }

  /** The threads a message can go to right now, the last active first. */
  threadsToSendTo(): SendTo[] {
    const since = Date.now() - this.nodeOnlineTtlSeconds * 1000;
    return this.db
      .listT3Nodes()
      .filter((n) => Date.parse(n.syncedAt) >= since && (n.relayUrl || n.host === this.hubHost))
      .flatMap((n) => n.payload.threads.map((t) => ({ ...t, host: n.host })))
      .filter((t) => !t.isSubagent)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((t) => ({ host: t.host, id: t.id, project: t.projectTitle, title: t.title, agent: t.provider, updatedAt: t.updatedAt }));
  }

  /** Why an answer for T3 comes too late, or null while it is still waiting for one. */
  private lateForT3({ card, replies }: SeenCard): string | null {
    const last = [...this.sendingToT3.values()].findLast((s) => s.card === card) ?? this.db.lastT3Send(card);
    if (last && !replies.includes(last.key)) return `You already answered ${quote(last.message)}.`;
    const waits =
      !this.db.listDismissedItemIds().has(card) &&
      this.db.listT3Nodes().some(
        ({ host, payload }) =>
          (payload.workflowQuestions ?? []).some((q) => questionCardId(host, q) === card) ||
          payload.threads.some((t) =>
            t.pendingRequests.length > 0
              ? t.pendingRequests.some((r) => requestCardId(t, r) === card)
              : (t.runStatus === "waiting" || t.runStatus === "completed") && stopAlertId(t) === card
          )
      );
    return waits ? null : "This question is no longer waiting for an answer.";
  }

  /** Whether something a browser sent got here, for one that never heard back. */
  async arrived(key: string): Promise<boolean> {
    const sending = await this.sendingToT3.get(key)?.result.catch(() => null);
    return sending?.ok || this.db.hasReply(`rep_${key}`) || this.db.hasT3Send(key);
  }

  /** What goes into a thread without the human's own device behind it. The agent there can't tell by itself. */
  asNotTheirs(req: T3ActionRequest): T3ActionRequest {
    if (!this.watch.marks || !req.message?.trim() || (req.action !== "send" && req.action !== "start")) return req;
    return { ...req, message: `${req.message.trimEnd()}\n\n${NOT_FROM_THEM}` };
  }

  async runT3Action(
    asked: T3ActionRequest,
    scope?: ScopeContext
  ): Promise<{ ok: boolean; status?: number; output?: unknown; error?: string }> {
    const req = t3Action(asked);
    if (scope) {
      if (!req.host?.trim()) {
        return {
          ok: false,
          status: 403,
          error: `Scoped listener "${scope.policy.name}" requires an explicit \`host\`.`,
        };
      }
      if (!scope.policy.allowsHost(req.host)) {
        return {
          ok: false,
          status: 403,
          error: `Host "${req.host}" is outside scope "${scope.policy.name}".`,
        };
      }
    }
    const targetHost = req.host || this.hubHost;

    if (targetHost === this.hubHost) {
      const result = await executeLocalT3Action(req, undefined, undefined, this.localSignIn);
      if (result.ok && req.action !== "run") {
        await this.refreshLocalT3();
        this.broadcastStateAndAlerts();
      }
      return result;
    }

    const node = this.db.getT3Node(targetHost);
    if (!node) {
      const joinUrl = scope ? scope.boardUrl : this.boardUrl;
      return {
        ok: false,
        error: `Unknown T3 host "${targetHost}". Run "board join ${joinUrl}" on that machine.`,
      };
    }
    if (!node.relayUrl) {
      return { ok: false, error: `Host "${targetHost}" is registered read-only (no relay URL).` };
    }

    try {
      const res = await fetch(`${node.relayUrl.replace(/\/$/, "")}/action`, {
        method: "POST",
        // From here it would be taken along to places that trust this computer
        redirect: "error",
        headers: { "content-type": "application/json" },
        // Always with a ticket: whether the machine wants one depends on how it joined, which only it knows
        body: JSON.stringify({ ...req, ticket: this.signIns.ticket(node.host, req) }),
        // Longer than the other side gives it, so a slow send isn't taken for a failed one
        signal: AbortSignal.timeout(req.mode ? 95_000 : req.action === "send" ? 75_000 : 30_000),
      });
      const { ok, output, error } = (await res.json()) as { ok?: unknown; output?: unknown; error?: unknown };
      if (ok === true && req.action !== "run") {
        this.broadcastStateAndAlerts();
      }
      return { ok: ok === true, output, ...(typeof error === "string" && { error }) };
    } catch (err) {
      // Bun's own words for this name the machine's address
      const redirected = (err as { code?: unknown } | null)?.code === "UnexpectedRedirect";
      const why = redirected ? "it answered with a redirect, which Board doesn't follow" : err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Could not reach relay on "${targetHost}": ${why}` };
    }
  }

  private broadcastStateAndAlerts(): void {
    const state = this.getState();
    this.emit({ type: "state", data: state });

    const { loud, more } = this.quiet.sort(state.needsYou);
    this.push?.changed(state.needsYou, more);
    for (const item of loud) {
      if (!this.shouldAlert(item)) continue;
      this.alertHere(item);
      void this.push?.alert(item, state.needsYou);
    }
    void this.quiet.morning(state.needsYou);
  }

  /** On this computer and on every page that is open. */
  private alertHere(item: NeedsYouItem): void {
    this.emit({ type: "needs_you", data: item });
    const subtitle = [item.repo, item.host, item.actor].filter(Boolean).join(" · ");
    this.sendMacosNotification(`Board · ${item.state === "blocked" ? "Blocked" : "Needs You"}`, item.message, subtitle);
  }

  /** What came in during quiet hours, in one notification. A single question can come as itself. */
  private async tellHeld(items: NeedsYouItem[], waiting: NeedsYouItem[], reach: Reach): Promise<boolean> {
    // One that buzzed in the night may still have its own notification, and a browser would only change its words
    const first = items.find((i) => i.state !== "blocked") ?? items[0]!;
    const text = quietText(items, isNight(this.quiet.hours()));
    if (!reach.told.includes(HERE)) {
      if (items.length === 1) this.alertHere(first);
      else {
        this.emit({ type: "quiet_over", data: text });
        this.sendMacosNotification(text.title, text.body);
      }
      reach.heard(HERE);
    }
    if (!this.push) return false;
    return items.length === 1 ? this.push.alert(first, waiting, reach) : this.push.summary(text, first, waiting, reach);
  }

  /**
   * Decides whether a NeedsYouItem should trigger external notifications (SSE `needs_you`,
   * Web Push, macOS banner). Every item is still visible in `state.needsYou`.
   * - Each item ID is marked notified once so lingering items never re-alert.
   * - Tool approvals (`kind === "t3-request"` with `requestKind !== "waiting"`) are coalesced
   *   per `(host, threadId)` to at most one alert per `approvalCooldownMs` window.
   * - Board posts (`kind === "post"`), workflow questions (`kind === "t3-question"`), and
   *   waiting/stop items (`requestKind === "waiting"`) are never throttled by approval cooldowns.
   */
  private shouldAlert(item: NeedsYouItem): boolean {
    if (!this.db.markAlertNotified(item.id)) return false;
    if (item.kind === "t3-request" && item.requestKind !== "waiting") {
      const threadKey = `t3req-thread:${item.host}:${item.threadId}`;
      return this.db.markAlertNotifiedWithCooldown(threadKey, this.approvalCooldownMs);
    }
    return true;
  }

  /**
   * Whether a stopped T3 turn is still inside its brief post-stop grace period for
   * active back-and-forth human chat. If the agent replied within 15 minutes of a
   * direct human message, we wait `humanActiveWindowMinutes` (default 3m) before
   * surfacing the unanswered question on the board — keeping live chat noise-free while
   * still catching threads the human walked away from. Somebody who has just written there
   * twice is in a conversation, and reading an answer and writing back takes longer than that,
   * so there it is 15 minutes. Long unattended runs (>15m) and autonomous threads surface
   * immediately.
   */
  private isHumanActiveThread(t: T3Thread, nowMs: number): boolean {
    if (!t.lastHumanMessageAt || this.humanActiveWindowMinutes <= 0) return false;
    const stopMs = Date.parse(t.latestMessageAt || t.updatedAt);
    const humanMs = Date.parse(t.lastHumanMessageAt);
    if (!Number.isFinite(stopMs) || !Number.isFinite(humanMs)) return false;
    if (stopMs - humanMs > INTERACTIVE_TURN_WINDOW_MS) return false;
    const grace = this.humanActiveWindowMinutes * 60_000;
    const talking = humanMs - Date.parse(t.humanMessageBeforeAt ?? "") <= CONVERSATION_MS;
    return nowMs - stopMs < (talking ? Math.max(grace, CONVERSATION_GRACE_MS) : grace);
  }

  private sendMacosNotification(title: string, message: string, subtitle = ""): void {
    if (!this.notifyMacos || process.platform !== "darwin") return;
    const body = message.replace(/\s+/g, " ").slice(0, 140);
    const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const script = `display notification "${esc(body)}" with title "${esc(title)}" subtitle "${esc(subtitle)}"`;
    try {
      Bun.spawn(["osascript", "-e", script], { stdout: "ignore", stderr: "ignore" });
    } catch {
      // Non-fatal
    }
  }
}

/** Defense-in-depth check so delegated/subagent thread IDs never surface as t3stop even from older relays. */
function isSubagentThreadId(id: string): boolean {
  return /^thread:(?:delegated|subagent)/i.test(id);
}

const requestCardId = (t: T3Thread, req: T3PendingRequest) => `t3req:${t.host}:${req.id}`;
const questionCardId = (host: string, q: T3WorkflowQuestion) => `t3q:${host}:${q.runId}:${q.waitName}`;

/**
 * Stable identifier for a `t3stop` item that does not shift on millisecond `updatedAt` jitter:
 * prefers the last assistant message ID, then the last run ordinal, then a digest of the
 * closing message text for older relays that omit both fields.
 */
function stopAlertId(t: T3Thread): string {
  if (t.latestMessageId) return `t3stop:${t.host}:${t.id}:${t.latestMessageId}`;
  if (typeof t.lastRunOrdinal === "number") return `t3stop:${t.host}:${t.id}:run:${t.lastRunOrdinal}`;
  const digest = new Bun.CryptoHasher("sha256")
    .update(t.latestMessage || "")
    .digest("hex")
    .slice(0, 12);
  return `t3stop:${t.host}:${t.id}:msg:${digest}`;
}

/** Whether the human answered at or after this stop, on the board or in the thread itself. */
function answeredAfterStop(answeredAt: string | null | undefined, stopUpdatedAt: string): boolean {
  if (!answeredAt) return false;
  const resolvedMs = Date.parse(answeredAt);
  const stopMs = Date.parse(stopUpdatedAt);
  return Number.isFinite(resolvedMs) && Number.isFinite(stopMs) && resolvedMs >= stopMs;
}

/** The same PR, the same path, a folder and something in it, or a glob and a path it matches. */
export function sameTouch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.startsWith("#") || b.startsWith("#")) return false;
  const inside = (dir: string, path: string) => path.startsWith(`${dir.replace(/\/\*\*$/, "")}/`);
  const globbed = (glob: string, path: string) => /[*?[{]/.test(glob) && new Bun.Glob(glob).match(path);
  return inside(a, b) || inside(b, a) || globbed(a, b) || globbed(b, a);
}

export function isValidWorkState(value: unknown): value is WorkState {
  return (
    value === "working" ||
    value === "blocked" ||
    value === "needs-you" ||
    value === "todo" ||
    value === "done" ||
    value === "note"
  );
}
