import type { AlwaysKind, AlwaysRule } from "./always";
import type { ProjectLogo } from "./logos";
import type { LinkPreview } from "./previews";

/** How many of the latest posts the board carries. Older ones are fetched when they are needed. */
export const STREAM_LIMIT = 60;

export type WorkState = "working" | "blocked" | "needs-you" | "todo" | "done" | "note";

export type PostSource = "mcp" | "cli" | "t3" | "human" | "http";

export interface Reply {
  id: string;
  postId: string;
  createdAt: string;
  author: string;
  source: PostSource;
  message: string;
  /** Caller device/client summary for hub audit logs (not stored in SQLite). */
  via?: string;
  /** Written as the human, but not on a device that Board knows as theirs. Only on a board that watches for that. */
  unknownDevice?: true;
}

/** A picture attached to a post, served at `/api/images/<id>`. */
export interface PostImage {
  id: string;
  width: number;
  height: number;
}

export interface RexContext {
  /** Stable pane ID on the post's host. Session labels can change. */
  rexBlock?: string | null;
  rexSession?: string | null;
  /** Added by the hub while projecting board state. */
  rexConnected?: boolean;
}

/** Private, claim-bound event sent only to the enrolled pane watcher. */
export interface RexDelivery {
  postId: string;
  replyId: string;
  claim: string;
  text: string;
}

/** A web page, a pull request, a post on this board or a T3 thread. */
export interface PostLink {
  /** http(s), `post:post_…`, or `t3-thread://v2/<environment>/<thread>`. */
  url: string;
  name: string | null;
  /** What that post or thread is called now. Added by the hub, for those who may see it. */
  title?: string;
}

export interface Post extends RexContext {
  id: string;
  createdAt: string;
  agent: string;
  source: PostSource;
  host: string;
  repo: string | null;
  branch: string | null;
  topic: string | null;
  to: string | null;
  state: WorkState;
  message: string;
  /** Longer steps or context, shown on request. */
  details: string | null;
  threadId: string | null;
  choices: string[];
  /** The human may pick several choices. */
  multiSelect: boolean;
  /** The choice the agent would pick. */
  recommended: string | null;
  resolvedAt: string | null;
  /** Whether the agent has seen the human's answer. Null when there is none, or it is too old to tell. */
  pickup: "waiting" | "picked-up" | null;
  /** When the answer was sent to the agent's destination. */
  nudgedAt: string | null;
  /** The answer could be sent to the agent's destination. Added by the hub. */
  canNudge?: boolean;
  /** Sending it there was tried, and failed. Added by the hub. */
  deliveryFailed?: boolean;
  /** Sending the answer to the agent is currently in flight, or T3 has it and its agent hasn't yet. */
  delivering?: boolean;
  /** When the hub sends an answer its T3 thread refused again. Added by the hub. */
  retryAt?: string;
  /** The hub has stopped trying to send it. Added by the hub. */
  gaveUp?: boolean;
  /** What runs its T3 thread (claudeAgent, codex, ...), when the hub has seen it. Added by the hub. */
  provider?: string;
  /** The agent's T3 thread URL, when T3 still lists it. Added by the hub. */
  t3Url?: string | null;
  /** Screenshots and other pictures, in the order the agent gave them. */
  images: PostImage[];
  /** A page the human may need, such as a sign-in or approval, shown as a button. */
  actionUrl: string | null;
  /** What goes with a task. */
  links?: PostLink[];
  /** PR numbers ("#123") and paths the agent said it is changing. */
  touches: string[];
  /** When an open question closes by itself. */
  expiresAt: string | null;
  /** Who closed it: an agent's name, "you", "expired", or "replaced by post_…". Null when unknown. */
  resolvedBy: string | null;
  /** Optional isolation scope (e.g. "work") when created via a scoped listener. */
  scope?: string | null;
  /** A question the human saved for later. */
  deferred?: boolean;
  /** A question the human closed on the board without answering it. Not a yes, and `replies` has nothing about it. */
  dismissed?: true;
  /** What the human's pick from several says about the choices they left out. Stays however much is written after it. */
  meaning?: string;
  /** The same as on a reply, for what the human posts. */
  unknownDevice?: true;
  /** Nothing can wake its agent with what the human writes here. On open tasks, and on a post they have just written on. Added by the hub. */
  unreachable?: boolean;
  /** Set on a note for another agent. Null on anything else, and on notes from before this was kept. */
  handoff: Handoff | null;
  replies: Reply[];
}

/** Where something one agent left for another has got to. */
export interface Handoff {
  status: "open" | "taken" | "done" | "expired";
  /** Who took it, or closed it. */
  by: string | null;
  /** When it got there. */
  at: string;
  /** When the agent it is for was woken with it. */
  wokenAt: string | null;
  /** T3 has it, and the agent hasn't started on it yet. */
  waking?: boolean;
}

/** A question the human answered: their word on it, for agents to look back on. */
export interface Decision {
  postId: string;
  agent: string;
  repo: string | null;
  topic: string | null;
  question: string;
  choices: string[];
  askedAt: string;
  /** What their pick from several says about the choices they left out. */
  meaning?: string;
  answers: Array<{ message: string; author: string; source: PostSource; at: string; unknownDevice?: true }>;
}

/** Replies to an agent's earlier posts, handed over when it posts again. */
export interface PostAnswer {
  postId: string;
  question: string;
  /** By `source`: "human" and "cli" are the human, whatever the name says. */
  replies: Array<{ author: string; source: PostSource; message: string; unknownDevice?: true }>;
  /** The human dismissed the question instead of answering it. */
  dismissed?: true;
  /** What the human's words on it mean: on a task, on a question that was dismissed, and for choices they left out. */
  meaning?: string;
}

export interface AgentPresence extends RexContext {
  key: string;
  agent: string;
  source: PostSource;
  host: string;
  repo: string | null;
  branch: string | null;
  topic: string | null;
  state: WorkState;
  message: string;
  updatedAt: string;
  postId: string;
  /** The T3 thread it said it is running in. */
  threadId: string | null;
  /** The T3 host where that thread has been seen running. */
  threadHost: string | null;
  /** Nothing heard for a while, and no running T3 thread to vouch for it. */
  quiet: boolean;
  /** What runs its T3 thread, when the hub has seen it. */
  provider?: string;
}

export interface T3Project {
  id: string;
  title: string;
  workspaceRoot: string;
  /** The icon picked for it in T3: a Lucide icon name and a Tailwind color name. */
  icon?: { name: string; color: string } | null;
}

/** With what the board itself found out about it. */
export interface ShownProject extends T3Project {
  /** From its own folder, when that is on the computer the board runs on. Primary board only. */
  logo?: ProjectLogo;
}

export interface T3PullRequest {
  number: number;
  repository: string;
  url: string;
}

export interface T3PendingRequest {
  id: string;
  threadId: string;
  kind: string;
  summary: string;
  createdAt: string;
}

export interface T3WorkflowQuestion {
  runId: string;
  waitName: string;
  workflowName: string;
  prompt: string;
  choices: string[];
  createdAt: string;
}

export type T3RunStatus =
  | "running"
  | "queued"
  | "preparing"
  | "starting"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "idle";

export interface T3Thread {
  id: string;
  host: string;
  t3Url: string | null;
  projectId: string;
  projectTitle: string;
  title: string;
  provider: string;
  branch: string | null;
  worktreePath: string | null;
  isSubagent: boolean;
  parentThreadId: string | null;
  subagentCount?: number;
  runStatus: T3RunStatus;
  latestMessage: string | null;
  /** Full closing assistant message for waiting/completed top-level threads, so Needs You cards don't cut it off. */
  latestMessageFull?: string | null;
  /** ID of the latest assistant message, for stable stop-alert deduplication. */
  latestMessageId?: string | null;
  /** When the latest assistant message finished (immune to later thread metadata bumps). */
  latestMessageAt?: string | null;
  /** Ordinal of the latest finished run, fallback stop-alert identifier. */
  lastRunOrdinal?: number | null;
  /** The last thing the human asked in the thread: what it is working on. */
  latestAsk?: string | null;
  /** When the human last sent a direct message in this thread (excludes Board replies and agent/system relays). */
  lastHumanMessageAt?: string | null;
  /** The one of those before it, which tells a conversation from a task they left the thread with. */
  humanMessageBeforeAt?: string | null;
  updatedAt: string;
  pullRequests: T3PullRequest[];
  pendingRequests: T3PendingRequest[];
  /** What the agent running here last posted. Added by the hub. */
  post?: ThreadPost;
}

/** A thread that a message can go to, for the Share menu of the iPhone app. */
export interface SendTo {
  host: string;
  id: string;
  project: string;
  title: string;
  /** Which agent runs it. */
  agent: string;
  updatedAt: string;
}

export interface ThreadPost {
  presenceKey: string;
  postId: string;
  agent: string;
  repo: string | null;
  branch: string | null;
  message: string;
  updatedAt: string;
}

export interface T3NodeSyncPayload {
  host: string;
  t3Url: string | null;
  relayUrl: string | null;
  projects: T3Project[];
  threads: T3Thread[];
  workflowQuestions: T3WorkflowQuestion[];
  signIn?: T3SignInStatus;
}

/** Whether the human lets Board put what they write into running turns on a machine. An older version there doesn't say. */
export interface T3SignInStatus {
  /** `partly` is approved for less than full access, so it only reaches some threads. */
  state: "off" | "on" | "partly" | "ended";
  /** When T3 stops taking it. */
  until?: string;
}

export interface T3NodeSummary {
  host: string;
  t3Url: string | null;
  relayUrl: string | null;
  syncedAt: string;
  online: boolean;
  projectCount: number;
  activeThreadCount: number;
  projects: ShownProject[];
  /** Primary board only. */
  signIn?: T3SignInStatus;
}

/**
 * What you had in front of you when you answered. Board turns an answer down when that has changed
 * since, so one that comes late can't go out over something newer. Only the board sends it.
 */
export interface SeenPost {
  /** What you had written on it before, with anything still on its way. */
  replies: string[];
  open: boolean;
}

/** The same for something in T3. */
export interface SeenCard {
  /** The request or the message that is waiting. */
  card: string;
  replies: string[];
}

export type NeedsYouItem =
  | {
      id: string;
      kind: "post";
      rexBlock?: string | null;
      rexSession?: string | null;
      rexConnected?: boolean;
      host: string;
      repo: string | null;
      branch: string | null;
      actor: string;
      state: "needs-you" | "blocked";
      title: string;
      message: string;
      details: string | null;
      createdAt: string;
      postId: string;
      choices: string[];
      multiSelect: boolean;
      recommended: string | null;
      images: PostImage[];
      actionUrl: string | null;
      replies: Reply[];
      threadId: string | null;
      /** The agent's T3 thread, when T3 still lists it. */
      t3Url: string | null;
      /** What runs that thread, when the hub has seen it. */
      provider?: string;
      /** Nothing can wake this agent with the answer: it has to come back for it. */
      unreachable?: boolean;
      /** A kind of question the human could always say yes to here. Primary board only. */
      alwaysKind?: AlwaysKind;
      /** Why it is asked although the human always says yes to this kind. */
      askedAnyway?: string;
    }
  | {
      id: string;
      kind: "t3-request";
      host: string;
      repo: string;
      branch: string | null;
      actor: string;
      state: "needs-you";
      title: string;
      message: string;
      details?: string | null;
      createdAt: string;
      threadId: string;
      t3Url: string | null;
      requestKind: string;
      /** Goes back with an answer. Primary board only. */
      seen?: SeenCard;
    }
  | {
      id: string;
      kind: "t3-question";
      host: string;
      repo: string | null;
      branch: string | null;
      actor: string;
      state: "needs-you";
      title: string;
      message: string;
      details?: string | null;
      createdAt: string;
      runId: string;
      waitName: string;
      choices: string[];
      t3Url: string | null;
      seen?: SeenCard;
    };

export type HookEvent = "reply" | "handoff" | "todo_done" | "thread_reply" | "wait_over" | "handoff_unclaimed";

export interface AgentHookSummary {
  agent: string;
  url: string;
  hasSecret: boolean;
  events: HookEvent[];
  createdAt: string;
  updatedAt: string;
  lastSentAt: string | null;
  lastStatus: number | null;
  lastError: string | null;
}

export interface AgentEvent {
  seq: number;
  event: HookEvent;
  agent: string;
  postId: string;
  createdAt: string;
  text: string;
  post: Post;
  /** Missing when the human dismissed the question. */
  reply?: Reply;
  dismissed?: true;
}

export interface BoardState {
  generatedAt: string;
  boardUrl: string;
  mcpUrl: string;
  hubHost: string;
  /** What waits on the human, oldest first. */
  needsYou: NeedsYouItem[];
  /** What can wait: open tasks (state="todo"), and questions the human saved for later. Newest first. */
  todos: Post[];
  /** Tasks that were done lately, the last one first. */
  doneTasks?: Post[];
  now: {
    t3Threads: T3Thread[];
    agents: AgentPresence[];
  };
  stream: Post[];
  /** What the human wrote in the last day that its agent hasn't had, however old the post. */
  undelivered: Post[];
  nodes: T3NodeSummary[];
  /** Registered outbound agent webhooks (secrets omitted). */
  hooks?: AgentHookSummary[];
  /** What the human always says yes to. Primary board only. */
  alwaysYes?: AlwaysRule[];
  /** What the human decided for the whole board. Primary board only. */
  settings?: BoardSettings;
  /** What is behind the links in `stream`, by address. Not for agents. */
  previews?: Record<string, LinkPreview>;
  /**
   * What GitHub said about some of them is left out there, since that is only for the human's own devices. It has
   * another value each time that changes, and `/api/previews` gives it to one of those.
   */
  heldPreviews?: string;
  /** Another one each time that something waits for the human to confirm it. Gone while nothing does. Primary board only. */
  confirm?: string;
  /** Everything on it is made up, and starts over every hour. */
  demo?: true;
}

export interface BoardSettings {
  /** Whether what one agent leaves for another may wake it. */
  agentsWake: boolean;
  /** What the human writes to a busy agent waits for its turn to end, or goes in at once where they allowed it. */
  whenBusy: "wait" | "now";
  /** Missing from a board that doesn't have them yet. */
  quietHours?: QuietHours;
  /** Whether the board finds out what is behind the links in updates. Missing from a board that can't yet. */
  linkPreviews?: boolean;
}

/** When nothing buzzes but what is urgent, every day between two times. */
export interface QuietHours {
  on: boolean;
  /** Like 07:00. When they end earlier than they start, that is the next day. */
  from: string;
  to: string;
  /** Where those times are, as browsers name it. Null until somebody has set them. */
  zone: string | null;
}

export interface CreatePostInput {
  /** Picked by the board in a browser, so adding the same task again changes nothing. */
  id?: string;
  message: string;
  /** With choices: the human may pick several. */
  multiSelect?: boolean;
  /** Longer steps or context, shown on request. */
  details?: string | null;
  state?: WorkState;
  agent?: string;
  source?: PostSource;
  host?: string;
  repo?: string | null;
  branch?: string | null;
  topic?: string | null;
  to?: string | null;
  threadId?: string | null;
  rexBlock?: string | null;
  rexSession?: string | null;
  /** IDs of uploaded images. */
  images?: string[];
  actionUrl?: string | null;
  /** Checked by whoever took them in, as `readLinks` does. */
  links?: PostLink[];
  touches?: string[];
  expiresInMinutes?: number;
  /** ISO time to bring an open question back to Needs you. */
  /** An earlier question of the same agent's that this one replaces. */
  supersedes?: string | null;
  /** The agent's earlier post with this key gives way to this one. */
  replaceKey?: string | null;
  choices?: string[];
  /** The choice the agent would pick. */
  recommended?: string | null;
  /** Optional webhook URL to POST when the human replies or resolves this post. */
  callbackUrl?: string | null;
  /** Optional Standard Webhooks signing secret (`whsec_...`) for `callbackUrl`. */
  callbackSecret?: string | null;
  /** Server-stamped isolation scope when created via a scoped listener. */
  scope?: string | null;
}

export interface CreateReplyInput {
  postId: string;
  /** Picked by the board in a browser, so sending the same reply again changes nothing. */
  id?: string;
  message: string;
  author?: string;
  source?: PostSource;
  resolve?: boolean;
  /** The device of the human's it is from, or "" for none of theirs. Said by the server, and never by who sends it. */
  device?: string;
  /** Puts a finished task back on the human's list. Only the board itself can. */
  reopen?: boolean;
}

export interface T3ActionRequest {
  host?: string;
  /** `run` asks how the run a message started is doing. */
  action: "start" | "send" | "signal" | "show" | "run";
  project?: string;
  threadId?: string;
  message?: string;
  title?: string;
  worktree?: string;
  branch?: string;
  runId?: string;
  messageId?: string;
  waitName?: string;
  value?: unknown;
  /**
   * Put a message into the turn that is running, where T3 can. Otherwise it is the next turn, as always.
   * Only for what the human wrote, so only the hub says it, and nothing that comes from outside.
   */
  mode?: "steer";
}

/** How a run is doing, by the clock of the machine it is on. */
export interface T3Run {
  status: string;
  /** How long it has run, or ran. Null when it never started. */
  ranMs: number | null;
  /** The agent has read the message that was put into it, when T3 says so. */
  read?: boolean;
  /** The message began this one, so it wasn't put into it, or T3 took it out again. */
  own?: true;
}
