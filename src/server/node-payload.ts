import type {
  T3NodeSyncPayload,
  T3PendingRequest,
  T3Project,
  T3PullRequest,
  T3RunStatus,
  T3SignInStatus,
  T3Thread,
  T3WorkflowQuestion,
} from "../shared/types";

type Said = Record<string, unknown>;
/** One for each field there is, so a new one can't be forgotten here. What gives undefined is left out. */
type Readers<T> = { [K in keyof T]-?: (value: unknown, said: Said) => T[K] | undefined };

const isObject = (value: unknown): value is Said => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const textOrNull = (value: unknown) => (typeof value === "string" ? value : null);
/** Older versions don't say it at all, which is something else than that there is none. */
const maybeText = (value: unknown) => (value === undefined ? undefined : textOrNull(value));
const time = (otherwise: () => string) => (value: unknown) =>
  typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : otherwise();
const now = () => new Date().toISOString();
const longAgo = () => new Date(0).toISOString();
/** The board makes links of these. */
const link = (value: unknown) =>
  typeof value === "string" && URL.canParse(value) && /^https?:$/.test(new URL(value).protocol) ? value : null;

function read<T>(readers: Readers<T>, said: Said): T {
  const out = {} as T;
  for (const key in readers) {
    const value = readers[key](said[key], said);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Those that have what they can't do without. */
const list = <T>(readers: Readers<T>, needs: keyof T & string, more: Partial<T> = {}) => (value: unknown): T[] =>
  (Array.isArray(value) ? value : [])
    .filter(isObject)
    .map((item) => ({ ...read(readers, item), ...more }))
    .filter((item) => Boolean(item[needs]));

const RUN_STATUSES = new Set<T3RunStatus>([
  "running", "queued", "preparing", "starting", "waiting", "completed", "failed", "cancelled", "interrupted", "idle",
]);

const project: Readers<T3Project> = {
  id: text,
  title: text,
  workspaceRoot: text,
  icon: (value) =>
    isObject(value) && typeof value.name === "string" && typeof value.color === "string"
      ? { name: value.name, color: value.color }
      : value === undefined ? undefined : null,
};

const pullRequest: Readers<T3PullRequest> = {
  number: (value) => (typeof value === "number" ? value : 0),
  repository: text,
  url: (value) => link(value) ?? "",
};

const request: Readers<T3PendingRequest> = { id: text, threadId: text, kind: text, summary: text, createdAt: time(now) };

const question: Readers<T3WorkflowQuestion> = {
  runId: text,
  waitName: text,
  workflowName: text,
  prompt: text,
  choices: (value) => (Array.isArray(value) ? value.filter((choice) => typeof choice === "string") : []),
  createdAt: time(now),
};

const thread: Readers<T3Thread> = {
  id: text,
  host: text,
  t3Url: link,
  projectId: text,
  projectTitle: text,
  title: text,
  provider: text,
  branch: textOrNull,
  worktreePath: textOrNull,
  isSubagent: (value) => value === true,
  parentThreadId: textOrNull,
  subagentCount: (value) => (typeof value === "number" ? value : undefined),
  runStatus: (value) => (RUN_STATUSES.has(value as T3RunStatus) ? (value as T3RunStatus) : "idle"),
  latestMessage: textOrNull,
  latestMessageFull: maybeText,
  latestMessageId: maybeText,
  latestMessageAt: maybeText,
  lastRunOrdinal: (value) => (value === undefined ? undefined : typeof value === "number" ? value : null),
  latestAsk: maybeText,
  lastHumanMessageAt: maybeText,
  humanMessageBeforeAt: maybeText,
  updatedAt: time(longAgo),
  pullRequests: list(pullRequest, "url"),
  pendingRequests: (value, said) => list(request, "id", { threadId: text(said.id) })(value),
  // Only the board adds this
  post: () => undefined,
};

const SIGN_INS: ReadonlySet<unknown> = new Set<T3SignInStatus["state"]>(["off", "on", "partly", "ended"]);

/**
 * What a machine says about its T3, field by field. It can be an older or a newer version, and with a
 * key it can be anything, which must not break the board for everybody else.
 */
export function readNode(said: unknown): T3NodeSyncPayload | null {
  const host = isObject(said) ? text(said.host).trim() : "";
  if (!isObject(said) || !host) return null;
  const { signIn } = said;
  return {
    host,
    t3Url: link(said.t3Url),
    relayUrl: link(said.relayUrl),
    projects: list(project, "id")(said.projects),
    threads: list(thread, "id", { host })(said.threads),
    workflowQuestions: list(question, "runId")(said.workflowQuestions),
    ...(isObject(signIn) && SIGN_INS.has(signIn.state) && {
      signIn: { state: signIn.state as T3SignInStatus["state"], ...(typeof signIn.until === "string" && { until: signIn.until }) },
    }),
  };
}
