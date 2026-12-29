import type { AlwaysKind, AlwaysRule } from "../shared/always";
import type { PostKind } from "../shared/kinds";
import { Database } from "bun:sqlite";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import type {
  AgentHookSummary,
  AgentPresence,
  CreatePostInput,
  CreateReplyInput,
  Decision,
  Handoff,
  HookEvent,
  Post,
  PostImage,
  PostLink,
  PostSource,
  Reply,
  T3NodeSyncPayload,
  WorkState,
} from "../shared/types";
import { boardHomeDir, ownFile } from "../shared/home";
import { webUrl } from "../shared/links";
import { keptName, whyNotBoards } from "../shared/reserved-names";
import type { LinkPreview } from "../shared/previews";
import { DONE, isOwnTask, isTask } from "../shared/tasks";
import { failedAfter, type Delivery } from "./delivery";
import type { AgentSession } from "./handoffs";
import { fileName, ImageFiles, imageId, type StoredImage } from "./image-files";
import { type ImageInfo, MAX_IMAGES_PER_POST } from "./images";
import { notPicked } from "./picks";
import type { ScopePolicy } from "./scope";
import type { ReplyWake, WakeReply } from "./thread-replies";
import type { Notice, NoticeItem, Wait, Waited } from "./waits";
import { validateWebhookUrl } from "./webhook";

/** Browsers and apps with alerts, for each device. */
const MAX_PUSH_EACH = 5;

export interface PushSubscriptionKeys {
  endpoint: string;
  p256dh: string;
  auth: string;
  /** Whether this device's alerts say what is asked. Left as it was when not given. */
  showQuestion?: boolean;
  /** The machine it is on, if the tailnet knows it. */
  device?: string | null;
  /** The bundle ID of the iPhone app, when it is that and not a browser. */
  topic?: string | null;
  /** Apple's test server knows this phone, because its app came straight from Xcode. */
  sandbox?: boolean;
}

export interface PushLogEntry {
  id: number;
  sentAt: string;
  alertKey: string | null;
  endpointHost: string;
  status: number | null;
  ok: boolean;
  error: string | null;
}

/** With what only the server needs to know. */
type StoredHook = AgentHookSummary & { secret: string | null; keyId: string | null };

/** What the human changes about something on their own list. */
export interface TaskChange {
  title?: string;
  instructions?: string;
  links?: PostLink[];
}

/** What came of asking about a link. */
export interface PreviewFound {
  title: string | null;
  state?: LinkPreview["state"];
  own?: boolean;
  image?: { bytes: Uint8Array; info: ImageInfo } | null;
}

export interface StoredT3Node {
  host: string;
  t3Url: string | null;
  relayUrl: string | null;
  syncedAt: string;
  payload: T3NodeSyncPayload;
  /** The key it joined with, when it is on a network that needs one. */
  keyId: string | null;
}

export function defaultDbPath(): string {
  return ownFile(boardHomeDir(), "board.sqlite");
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/** Agents write the same repo as "gui", "brijr/gui" or a clone URL. */
export function normalizeRepo(repo: string | null | undefined): string | null {
  const name = repo
    ?.trim()
    .replace(/[\\/]+$/, "")
    .replace(/\.git$/i, "")
    .split(/[\\/:]/)
    .at(-1)
    ?.trim();
  return name || null;
}

function buildPresenceKey(
  agent: string,
  host: string,
  repo: string | null,
  branch: string | null,
  threadId: string | null,
  rexBlock: string | null
): string {
  if (rexBlock) return JSON.stringify(["rex", agent.toLowerCase(), host.toLowerCase(), rexBlock]);
  const scope = threadId || branch || "_";
  return `${agent}@${host}:${repo?.toLowerCase() || "_"}:${scope}`;
}

/** `isOwnTask` and `isTask`, for the database. */
const isOwn = (t = "posts") => `${t || "posts"}.state = 'todo' AND lower(trim(${t || "posts"}.agent)) = 'you'`;
/** The human has it on their own list, where its link should still lead somewhere. */
const IS_SAVED = `EXISTS (
   SELECT 1 FROM posts t WHERE ${isOwn("t")} AND t.links_json LIKE '%"post:' || posts.id || '"%')`;
const IS_TASK = `(state = 'todo' AND deferred_at IS NULL AND coalesce(choices_json, '[]') = '[]')`;
/** The human closed it, or its agent said it is done. One its agent took back was never done. */
const WAS_DONE = `(resolved_at IS NOT NULL AND (
   lower(resolved_by) = 'you'
   OR EXISTS (SELECT 1 FROM replies r WHERE r.post_id = posts.id AND r.source IN ('human', 'cli') AND r.author = posts.resolved_by)
   OR lower(resolved_by) = lower(agent) AND (
     SELECT r.author = posts.resolved_by AND r.message = '${DONE}' FROM replies r
     WHERE r.post_id = posts.id ORDER BY r.rowid DESC LIMIT 1)))`;

function scopePostSql(
  policy: ScopePolicy,
  alias = ""
): { clause: string; params: [string, string, string] } {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const shortHost = `lower(CASE WHEN instr(${col("host")}, '.') > 0 THEN substr(${col("host")}, 1, instr(${col("host")}, '.') - 1) ELSE ${col("host")} END)`;
  return {
    clause: `NOT (${isOwn(alias)}) AND ((${col("scope")} IS NOT NULL AND lower(${col("scope")}) = ?) OR (${col("scope")} IS NULL AND ${shortHost} IN (SELECT value FROM json_each(?)) AND (${col("repo")} IS NULL OR lower(${col("repo")}) IN (SELECT value FROM json_each(?)))))`,
    params: [policy.name, JSON.stringify([...policy.hosts]), JSON.stringify([...policy.repos])],
  };
}

/** Everything about a post that a search looks in, one field to a line. The browser's filter reads the same ones. */
const SEARCHED = [
  ...["message", "details", "repo", "agent", "topic", "branch", "action_url", "rex_block", "rex_session"].map((col) => `posts.${col}`),
  `(SELECT group_concat(json_extract(l.value, '$.url') || char(10) || coalesce(json_extract(l.value, '$.name'), ''), char(10)) FROM json_each(posts.links_json) l)`,
]
  .map((text) => `coalesce(${text}, '')`)
  .join(` || char(10) || `);

/**
 * A pattern for text with `word` somewhere in it, in capitals or not. GLOB rather than LIKE, which
 * only knows the capitals of English and gives % and _ a meaning. In brackets, every character is itself.
 */
export function containsPattern(word: string): string {
  const letter = (c: string) => {
    const forms = new Set([c, c.toLowerCase(), c.toUpperCase()].filter((f) => [...f].length === 1));
    return forms.size > 1 || "*?[".includes(c) ? `[${[...forms].join("")}]` : c;
  };
  return `*${[...word].map(letter).join("")}*`;
}

/** Where a search left off: the last post it returned. Says nothing the caller hasn't been given. */
const searchCursor = (p: Post) => `${p.createdAt},${p.id}`;

/** Something left for an agent to take on. A post in any other state is about its own author's work. */
const IS_HANDOFF = `(state = 'note' AND to_target IS NOT NULL)`;
/** Something the human writes on this post is owed to its agent: on a question once it closes, on a task at any point. */
const owesAnswer = (t = "posts") =>
  `(${t}.state IN ('needs-you', 'blocked') AND ${t}.resolved_at IS NOT NULL
    OR ${t}.state = 'todo' AND lower(${t}.agent) <> 'you')`;
/** The human wrote something on this post that its agent has neither read nor been sent. */
const HAS_UNHAD = `EXISTS (SELECT 1 FROM replies r
   WHERE r.post_id = posts.id AND r.source IN ('human', 'cli') AND r.had_at IS NULL)`;
/** `kindOf`, for the database. */
const IS_KIND: Record<PostKind, string> = {
  done: `state = 'done'`,
  answered: `(state IN ('needs-you', 'blocked', 'todo') AND resolved_at IS NOT NULL AND NOT ${IS_TASK})`,
  progress: `state = 'working'`,
  notes: `state = 'note'`,
};
/** What SQLite takes a negative limit to mean. */
const NO_LIMIT = -1;
/** A handoff nobody finishes closes by itself after this long. */
const HANDOFF_DAYS = 14;

/** Something an agent was to be told, and never read, is kept this long. */
const NOTICE_DAYS = 14;
const UNTOLD = `(woken_at IS NULL AND runs_json = '[]' AND (over = 1 OR next_at IS NOT NULL))`;

/** Looking after a handoff that nobody has picked up. */
export interface HandoffWatch {
  dueAt: number | null;
  why: string | null;
}

const toNotice = (r: Record<string, unknown>): Notice => ({
  kind: r.kind as Notice["kind"],
  agent: String(r.agent),
  scope: r.scope ? String(r.scope) : null,
  createdAt: String(r.created_at),
  items: JSON.parse(String(r.items_json)) as NoticeItem[],
});

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3_600_000).toISOString();

function handoffOf(row: Record<string, unknown>): Handoff | null {
  if (row.state !== "note" || !row.to_target) return null;
  const text = (value: unknown) => (value ? String(value) : null);
  const wokenAt = text(row.woken_at);
  if (row.resolved_at) {
    const by = text(row.resolved_by);
    return by === "expired"
      ? { status: "expired", by: null, at: String(row.resolved_at), wokenAt }
      : { status: "done", by, at: String(row.resolved_at), wokenAt };
  }
  if (row.taken_at) return { status: "taken", by: text(row.taken_by), at: String(row.taken_at), wokenAt };
  // From before this was recorded
  if (row.taken_at === "") return null;
  return { status: "open", by: null, at: String(row.created_at), wokenAt };
}

/** How a dismissal is kept, in words an older version can show as they are. */
const DISMISSED_ROW = "Dismissed without an answer. This is not a yes.";
/** A dismissal is kept with the replies, so it reaches its agent the way they do. It is not shown as one. */
type StoredReply = Reply & { dismissed?: true };

export class BoardDb {
  readonly db: Database;
  /** Where pictures are kept. A board in memory has no folder and keeps them in the database. */
  private readonly imageFiles: ImageFiles | null = null;
  /** From when on to say so of what is written as the human, but not on a device of theirs. Null for never. */
  marksSince: string | null = null;

  /** Where it is kept, or a database that is open already. */
  constructor(from: string | Database = defaultDbPath()) {
    if (typeof from === "string" && from !== ":memory:") {
      mkdirSync(path.dirname(from), { recursive: true });
      this.imageFiles = new ImageFiles(path.join(path.dirname(from), "images"));
    }
    this.db = typeof from === "string" ? new Database(from, { create: true }) : from;
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 3000;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS posts (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        agent TEXT NOT NULL,
        source TEXT NOT NULL,
        host TEXT NOT NULL,
        repo TEXT,
        branch TEXT,
        topic TEXT,
        to_target TEXT,
        state TEXT NOT NULL,
        message TEXT NOT NULL,
        thread_id TEXT,
        choices_json TEXT,
        recommended TEXT,
        details TEXT,
        resolved_at TEXT,
        picked_up_at TEXT,
        nudged_at TEXT,
        delivery_claim TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_posts_created_at ON posts(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_posts_state_resolved ON posts(state, resolved_at);
      CREATE INDEX IF NOT EXISTS idx_posts_repo ON posts(repo);

      CREATE TABLE IF NOT EXISTS images (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        mime TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        -- Empty when the picture is a file in the images folder
        data BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS image_scopes (
        image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        PRIMARY KEY (image_id, scope)
      );
      -- Pictures the human sent to a T3 thread, which are on no post
      CREATE TABLE IF NOT EXISTS sent_images (
        image_id TEXT PRIMARY KEY REFERENCES images(id) ON DELETE CASCADE,
        sent_at TEXT NOT NULL
      );
      -- What a picture was called before Board took out more than its looks. An app that didn't do so itself says this
      CREATE TABLE IF NOT EXISTS image_names (
        name TEXT PRIMARY KEY,
        image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS replies (
        id TEXT PRIMARY KEY,
        post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        author TEXT NOT NULL,
        source TEXT NOT NULL,
        message TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_replies_post_id ON replies(post_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS presence (
        key TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        source TEXT NOT NULL,
        host TEXT NOT NULL,
        repo TEXT,
        branch TEXT,
        topic TEXT,
        state TEXT NOT NULL,
        message TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        post_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_presence_updated_at ON presence(updated_at DESC);

      CREATE TABLE IF NOT EXISTS t3_nodes (
        host TEXT PRIMARY KEY,
        t3_url TEXT,
        relay_url TEXT,
        synced_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notified_alerts (
        alert_key TEXT PRIMARY KEY,
        notified_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dismissed_items (
        id TEXT PRIMARY KEY,
        dismissed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS t3_sends (
        key TEXT PRIMARY KEY,
        card TEXT,
        message TEXT NOT NULL,
        sent_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      -- What is on its way to a T3 thread
      CREATE TABLE IF NOT EXISTS deliveries (
        post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
        host TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        message TEXT,
        by_human INTEGER NOT NULL,
        fails INTEGER NOT NULL,
        next_at INTEGER,
        runs_json TEXT NOT NULL,
        gave_up_at TEXT
      );

      -- Replies on their way to the other agents in a thread, a row for each message. Earlier versions
      -- leave these alone. One that was told stays for a while, for how often agents wake each other
      CREATE TABLE IF NOT EXISTS reply_wakes (
        id TEXT PRIMARY KEY,
        post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        agent TEXT NOT NULL,
        created_at TEXT NOT NULL,
        replies_json TEXT NOT NULL,
        board_url TEXT NOT NULL,
        -- Empty when it goes to a webhook
        host TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        fails INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER,
        runs_json TEXT NOT NULL DEFAULT '[]',
        woken_at TEXT,
        over INTEGER NOT NULL DEFAULT 0
      );

      -- What agents asked to be woken for, until it is over. The post may be deleted before that, so nothing
      -- here depends on it. Earlier versions leave these two tables alone
      CREATE TABLE IF NOT EXISTS waits (
        post_id TEXT NOT NULL,
        agent TEXT NOT NULL COLLATE NOCASE,
        -- The scoped board it asked on, or empty
        scope TEXT NOT NULL,
        created_at TEXT NOT NULL,
        post_json TEXT NOT NULL,
        PRIMARY KEY (post_id, agent, scope)
      );
      -- What Board tells an agent on its own account, a row for each message. One that didn't get there
      -- stays until the agent reads it
      CREATE TABLE IF NOT EXISTS agent_notices (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        agent TEXT NOT NULL COLLATE NOCASE,
        scope TEXT NOT NULL,
        created_at TEXT NOT NULL,
        items_json TEXT NOT NULL,
        -- Empty when it goes to a webhook
        host TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        fails INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER,
        runs_json TEXT NOT NULL DEFAULT '[]',
        woken_at TEXT,
        over INTEGER NOT NULL DEFAULT 0
      );
      -- What agents left for each other since Board looks after that. Handoffs from before, and those left
      -- while an earlier version ran, are not in here, so their senders never hear about them
      CREATE TABLE IF NOT EXISTS handoff_watch (
        post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
        -- When to tell the sender that nobody picked it up. Null once it was, or doesn't need to be
        due_at INTEGER,
        -- Why its agent couldn't be woken
        why TEXT
      );

      -- What was found out about the links in updates, a row for each address, also when that was nothing.
      -- It is there before a page is opened, so none is opened twice. Earlier versions leave this alone
      CREATE TABLE IF NOT EXISTS link_previews (
        url TEXT PRIMARY KEY,
        -- The first post with it, the only one that shows the picture
        post_id TEXT NOT NULL,
        -- When it was last in a post
        posted_at TEXT NOT NULL,
        found_at TEXT,
        title TEXT,
        state TEXT,
        image_id TEXT
      );

      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS push_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sent_at TEXT NOT NULL,
        alert_key TEXT,
        endpoint_host TEXT NOT NULL,
        status INTEGER,
        ok INTEGER NOT NULL,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_push_log_sent_at ON push_log(sent_at DESC);

      CREATE TABLE IF NOT EXISTS agent_hooks (
        agent TEXT PRIMARY KEY COLLATE NOCASE,
        url TEXT NOT NULL,
        secret TEXT,
        events_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_sent_at TEXT,
        last_status INTEGER,
        last_error TEXT
      );

      CREATE TABLE IF NOT EXISTS always_yes (
        repo TEXT NOT NULL COLLATE NOCASE,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (repo, kind)
      );
    `);

    // Additive migrations for existing databases
    for (const sql of [
      `ALTER TABLE posts ADD COLUMN choices_json TEXT;`,
      `ALTER TABLE posts ADD COLUMN recommended TEXT;`,
      `ALTER TABLE posts ADD COLUMN to_target TEXT;`,
      `ALTER TABLE posts ADD COLUMN details TEXT;`,
      `ALTER TABLE posts ADD COLUMN multi_select INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE posts ADD COLUMN images_json TEXT;`,
      `ALTER TABLE posts ADD COLUMN action_url TEXT;`,
      `ALTER TABLE posts ADD COLUMN touches_json TEXT;`,
      `ALTER TABLE posts ADD COLUMN expires_at TEXT;`,
      `ALTER TABLE posts ADD COLUMN remind_at TEXT;`,
      `ALTER TABLE posts ADD COLUMN resolved_by TEXT;`,
      `ALTER TABLE posts ADD COLUMN replace_key TEXT;`,
      `ALTER TABLE posts ADD COLUMN rex_block TEXT;`,
      `ALTER TABLE posts ADD COLUMN rex_session TEXT;`,
      `ALTER TABLE presence ADD COLUMN rex_block TEXT;`,
      `ALTER TABLE presence ADD COLUMN rex_session TEXT;`,
      `ALTER TABLE presence ADD COLUMN thread_id TEXT;`,
      `ALTER TABLE presence ADD COLUMN thread_host TEXT;`,
      `ALTER TABLE posts ADD COLUMN nudged_at TEXT;`,
      `ALTER TABLE posts ADD COLUMN delivery_claim TEXT;`,
      `ALTER TABLE posts ADD COLUMN callback_url TEXT;`,
      `ALTER TABLE posts ADD COLUMN callback_secret TEXT;`,
      `ALTER TABLE posts ADD COLUMN scope TEXT;`,
      // Nobody recorded who saw these answers; '' means unknown
      `ALTER TABLE posts ADD COLUMN picked_up_at TEXT;
       UPDATE posts SET picked_up_at = '' WHERE resolved_at IS NOT NULL;`,
      `ALTER TABLE push_subscriptions ADD COLUMN show_question INTEGER NOT NULL DEFAULT 1;`,
      `ALTER TABLE push_subscriptions ADD COLUMN device TEXT;`,
      `ALTER TABLE push_subscriptions ADD COLUMN topic TEXT;`,
      `ALTER TABLE push_subscriptions ADD COLUMN sandbox INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE posts ADD COLUMN taken_by TEXT;`,
      `ALTER TABLE posts ADD COLUMN woken_at TEXT;`,
      `ALTER TABLE posts ADD COLUMN deferred_at TEXT;`,
      // This was only kept for a post as a whole. The last answer to a question is still owed if the
      // post says so. What was written on tasks never went anywhere, and is too late to send now
      `ALTER TABLE replies ADD COLUMN had_at TEXT;
       UPDATE replies SET had_at = '';
       UPDATE posts SET picked_up_at = ''
       WHERE state = 'todo' AND picked_up_at IS NULL
         AND EXISTS (SELECT 1 FROM replies r WHERE r.post_id = posts.id);
       UPDATE replies SET had_at = NULL WHERE rowid IN (
         SELECT max(r.rowid) FROM replies r JOIN posts p ON p.id = r.post_id
         WHERE ${owesAnswer("p")} AND p.picked_up_at IS NULL AND r.source IN ('human', 'cli')
         GROUP BY p.id);`,
      // Nobody recorded what became of these either, so old ones don't all come back as open
      `ALTER TABLE posts ADD COLUMN taken_at TEXT;
       UPDATE posts SET taken_at = ''
       WHERE to_target IS NOT NULL AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 days');`,
      // The key each came in with, from a network that needs one
      `ALTER TABLE t3_nodes ADD COLUMN key_id TEXT;`,
      `ALTER TABLE agent_hooks ADD COLUMN key_id TEXT;`,
      `ALTER TABLE push_subscriptions ADD COLUMN key_id TEXT;`,
      `ALTER TABLE posts ADD COLUMN key_id TEXT;`,
      `ALTER TABLE posts ADD COLUMN links_json TEXT;`,
      // Which of the human's devices it was, in the access file
      `ALTER TABLE push_subscriptions ADD COLUMN known TEXT;`,
      `ALTER TABLE replies ADD COLUMN dismissed INTEGER;`,
      // 1 for a repo the human can write to. NULL for any other, and when that isn't known
      `ALTER TABLE link_previews ADD COLUMN own INTEGER;`,
      // Which device of the human's it is from, or '' for none of theirs. NULL on what isn't written as them
      `ALTER TABLE replies ADD COLUMN device TEXT;`,
      `ALTER TABLE posts ADD COLUMN device TEXT;`,
    ]) {
      try {
        this.db.exec(sql);
      } catch {
        // Column already exists
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_posts_scope ON posts(scope);
      CREATE INDEX IF NOT EXISTS idx_posts_thread ON posts(thread_id) WHERE thread_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_posts_callback_key ON posts(key_id) WHERE callback_url IS NOT NULL;
    `);
  }

  createPost(input: CreatePostInput, fallbackHost: string, keyId: string | null = null, device: string | null = null): Post {
    const id = input.id ?? makeId("post");
    const createdAt = new Date().toISOString();
    const agent = keptName(input.agent || "agent");
    const source: PostSource = input.source || "http";
    const hostName = (input.host || fallbackHost).trim().slice(0, 80);
    const host = input.rexBlock ? hostName.toLowerCase() : hostName;
    const repo = normalizeRepo(input.repo);
    const branch = input.branch?.trim() || null;
    const topic = input.topic?.trim() || null;
    const to = input.to?.trim().replace(/^@/, "") || null;
    const state: WorkState = input.state || "note";
    const message = input.message.trim();
    const details = input.details?.trim() || null;
    const threadId = input.threadId?.trim() || null;
    const rexBlock = input.rexBlock?.trim() || null;
    const rexSession = input.rexSession?.trim() || null;
    const choices = Array.isArray(input.choices)
      ? input.choices
          .map((c) => String(c).trim())
          .filter(Boolean)
          .slice(0, 8)
      : [];
    const recommended = choices.find((c) => c === input.recommended?.trim()) ?? null;
    const choicesJson = choices.length > 0 ? JSON.stringify(choices) : null;
    const multiSelect = choices.length > 1 && input.multiSelect === true;
    const images = this.findImages(input.images ?? []);
    const links = input.links ?? [];
    // Also where a version from before there were several looks
    const actionUrl = webUrl(input.actionUrl) ?? firstPage(links);
    const touches = normalizeTouches(input.touches);
    const asks = state === "needs-you" || state === "blocked";
    const minutes = Number(input.expiresInMinutes);
    const expiresAt =
      asks && minutes > 0
        ? new Date(Date.parse(createdAt) + Math.min(minutes, 7 * 24 * 60) * 60_000).toISOString()
        : null;
    const replaceKey = input.replaceKey?.trim().slice(0, 120) || null;
    const checkedCallback = input.callbackUrl ? validateWebhookUrl(input.callbackUrl) : null;
    const callbackUrl = checkedCallback?.ok ? checkedCallback.url : null;
    const callbackSecret = callbackUrl ? input.callbackSecret?.trim() || null : null;
    const scope = input.scope?.trim().toLowerCase() || null;

    if (replaceKey) {
      // A monitor's last check gives way to its new one, unless someone answered or saved it, or it is a
      // task that came in with another key.
      // Scoped posts can only replace posts within the same scope.
      if (scope) {
        this.db
          .query(
            `DELETE FROM posts
             WHERE lower(agent) = lower(?1) AND replace_key = ?2
               AND rex_block IS ?3 AND (?3 IS NULL OR host = ?4)
               AND lower(scope) = ?5
               AND (?6 IS NULL OR state <> 'todo' OR key_id IS ?6)
               AND NOT EXISTS (SELECT 1 FROM replies r WHERE r.post_id = posts.id)
               AND NOT ${IS_SAVED}
               AND NOT (state IN ('needs-you', 'blocked') AND resolved_at IS NULL)
               AND NOT (${IS_HANDOFF} AND resolved_at IS NULL AND coalesce(taken_at, '') <> '')`
          )
          .run(agent, replaceKey, rexBlock, host, scope, keyId);
      } else {
        this.db
          .query(
            `DELETE FROM posts
             WHERE lower(agent) = lower(?1) AND replace_key = ?2
               AND rex_block IS ?3 AND (?3 IS NULL OR host = ?4)
               AND (?5 IS NULL OR state <> 'todo' OR key_id IS ?5)
               AND NOT EXISTS (SELECT 1 FROM replies r WHERE r.post_id = posts.id)
               AND NOT ${IS_SAVED}
               AND NOT (state IN ('needs-you', 'blocked') AND resolved_at IS NULL)
               AND NOT (${IS_HANDOFF} AND resolved_at IS NULL AND coalesce(taken_at, '') <> '')`
          )
          .run(agent, replaceKey, rexBlock, host, keyId);
      }
    }

    this.db
      .query(
        `INSERT INTO posts (id, created_at, agent, source, host, repo, branch, topic, to_target, state, message, thread_id, choices_json, recommended, details, multi_select, images_json, action_url, touches_json, expires_at, replace_key, callback_url, callback_secret, rex_block, rex_session, scope, key_id, links_json, device, resolved_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, NULL)`
      )
      .run(
        id,
        createdAt,
        agent,
        source,
        host,
        repo,
        branch,
        topic,
        to,
        state,
        message,
        threadId,
        choicesJson,
        recommended,
        details,
        multiSelect ? 1 : 0,
        images.length > 0 ? JSON.stringify(images) : null,
        actionUrl,
        touches.length > 0 ? JSON.stringify(touches) : null,
        expiresAt,
        replaceKey,
        callbackUrl,
        callbackSecret,
        rexBlock,
        rexSession,
        scope,
        keyId,
        linksJson(links),
        device
      );

    if (input.supersedes) {
      this.db
        .query(
          `UPDATE posts SET resolved_at = ?1, resolved_by = ?2
           WHERE id = ?3 AND lower(agent) = lower(?4) AND resolved_at IS NULL`
        )
        .run(createdAt, `replaced by ${id}`, input.supersedes.trim(), agent);
      this.db.query(`DELETE FROM presence WHERE post_id = ?1`).run(input.supersedes.trim());
    }

    this.prunePresence();

    // Scoped presence key prevents concurrent sessions on different branches/threads from clobbering each other
    const presenceKey = buildPresenceKey(agent, host, repo, branch, threadId, rexBlock);
    // One T3 thread is one session, whatever repo or branch it said it was on before
    let endedOwnRow = false;
    if (threadId && state !== "note") {
      const { changes } = this.db
        .query(
          `DELETE FROM presence
           WHERE thread_id = ?1 AND lower(agent) = lower(?2)
             AND (key <> ?3 OR (?4 = 'done' AND (?5 IS NULL OR topic IS NULL OR lower(topic) = lower(?5))))`
        )
        .run(threadId, agent, presenceKey, state, topic);
      endedOwnRow = state === "done" && changes > 0;
      // The same agent in the same place, before it said which thread it was in
      if (state !== "done" || endedOwnRow) {
        this.db
          .query(
            `DELETE FROM presence
             WHERE thread_id IS NULL AND rex_block IS NULL AND lower(agent) = lower(?1) AND host = ?2
               AND lower(repo) IS lower(?3) AND (branch IS ?4 OR branch IS NULL)`
          )
          .run(agent, host, repo, branch);
      }
    }
    if (state === "working" || state === "blocked" || state === "needs-you") {
      this.db
        .query(
          `INSERT INTO presence (key, agent, source, host, repo, branch, topic, state, message, updated_at, post_id, thread_id, thread_host, rex_block, rex_session)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, ?13, ?14)
           ON CONFLICT(key) DO UPDATE SET
             source = excluded.source,
             branch = excluded.branch,
             topic = excluded.topic,
             state = excluded.state,
             message = excluded.message,
             updated_at = excluded.updated_at,
             post_id = excluded.post_id,
             thread_id = excluded.thread_id,
             rex_block = excluded.rex_block,
             rex_session = excluded.rex_session,
             repo = excluded.repo,
             thread_host = NULL`
        )
        .run(presenceKey, agent, source, host, repo, branch, topic, state, message, createdAt, id, threadId, rexBlock, rexSession);
    } else if (state === "done") {
      const cleared = endedOwnRow ? null : this.clearPresence({
        key: presenceKey,
        agent,
        host: input.host ? host : null,
        repo,
        branch,
        threadId,
        rexBlock,
        topic,
        scope,
      });
      // A done for one task closes that task's questions, and leaves the agent's others open.
      // Scoped posts never close questions outside their scope.
      if (scope) {
        this.db
          .query(
            `UPDATE posts
             SET resolved_at = ?1, resolved_by = ?2
             WHERE agent = ?2
               AND rex_block IS ?8
               AND (lower(scope) = ?9 OR (scope IS NULL AND lower(host) = lower(?3)))
               AND ((?8 IS NOT NULL AND host = ?3) OR thread_id = ?6
                    OR (host = ?3 AND lower(repo) IS lower(?4) AND branch IS ?5
                        AND (?6 IS NULL OR thread_id IS NULL)))
               AND (?7 IS NULL OR topic IS NULL OR lower(topic) = lower(?7))
               AND state IN ('needs-you', 'blocked') AND resolved_at IS NULL`
          )
          .run(createdAt, agent, cleared?.host ?? host, repo, cleared ? cleared.branch : branch, threadId, topic, rexBlock, scope);
      } else {
        this.db
          .query(
            `UPDATE posts
             SET resolved_at = ?1, resolved_by = ?2
             WHERE agent = ?2
               AND rex_block IS ?8
               AND ((?8 IS NOT NULL AND host = ?3) OR thread_id = ?6
                    OR (host = ?3 AND lower(repo) IS lower(?4) AND branch IS ?5
                        AND (?6 IS NULL OR thread_id IS NULL)))
               AND (?7 IS NULL OR topic IS NULL OR lower(topic) = lower(?7))
               AND state IN ('needs-you', 'blocked') AND resolved_at IS NULL`
          )
          .run(createdAt, agent, cleared?.host ?? host, repo, cleared ? cleared.branch : branch, threadId, topic, rexBlock);
      }
    }

    return {
      id,
      createdAt,
      agent,
      source,
      host,
      repo,
      branch,
      topic,
      to,
      state,
      message,
      details,
      threadId,
      rexBlock,
      rexSession,
      choices,
      multiSelect,
      recommended,
      images,
      actionUrl,
      ...(links.length > 0 && { links }),
      touches,
      expiresAt,
      resolvedBy: null,
      resolvedAt: null,
      pickup: null,
      nudgedAt: null,
      scope,
      handoff: state === "note" && to ? { status: "open", by: null, at: createdAt, wokenAt: null } : null,
      ...(state === "todo" && choices.length > 0 && { deferred: true }),
      ...this.markOf(device, createdAt),
      replies: [],
    };
  }

  /**
   * Clears the presence a "done" refers to. Agents often leave out the host or
   * branch they started with, so when there is no exact match but only one row
   * it could mean, that row is cleared. With several, guessing could hide
   * another live session, so none are.
   */
  private clearPresence(done: {
    key: string;
    agent: string;
    host: string | null;
    repo: string | null;
    branch: string | null;
    threadId: string | null;
    rexBlock: string | null;
    topic: string | null;
    scope?: string | null;
  }): { host: string; branch: string | null } | null {
    const take = (row: Record<string, unknown>) => {
      this.db.query(`DELETE FROM presence WHERE key = ?1`).run(String(row.key));
      return { host: String(row.host), branch: row.branch ? String(row.branch) : null };
    };
    // Finishing one task leaves the row for another one the agent is on
    const otherTask = (row: Record<string, unknown>) =>
      Boolean(done.topic && row.topic && String(row.topic).toLowerCase() !== done.topic.toLowerCase());
    const inSameScope = (row: Record<string, unknown>) => {
      if (!done.scope) return true;
      const post = this.getPost(String(row.post_id));
      if (post?.scope) return post.scope.toLowerCase() === done.scope.toLowerCase();
      return Boolean(done.host && String(row.host).toLowerCase() === done.host.toLowerCase());
    };

    const exact = this.db
      .query(`SELECT key, host, branch, topic, post_id FROM presence WHERE key = ?1`)
      .get(done.key) as Record<string, unknown> | null;
    if (exact) return otherTask(exact) || !inSameScope(exact) ? null : take(exact);

    if (done.rexBlock) return null;
    const candidates = this.listPresenceFor(done.agent, done.repo).filter(
      (r) =>
        !r.rex_block &&
        (!done.host || r.host === done.host) &&
        // Another thread's row is another session
        (!done.threadId || !r.thread_id) &&
        (!done.branch || !r.branch || r.branch === done.branch) &&
        !otherTask(r) &&
        inSameScope(r)
    );
    return candidates.length === 1 ? take(candidates[0]!) : null;
  }

  private listPresenceFor(agent: string, repo: string | null): Record<string, unknown>[] {
    return this.db
      .query(`SELECT * FROM presence WHERE lower(agent) = lower(?1) AND lower(repo) IS lower(?2)`)
      .all(agent, normalizeRepo(repo)) as Record<string, unknown>[];
  }

  /** Branches (or null) this agent is still shown as active on for a repo. */
  activeScopes(
    agent: string,
    repo: string | null,
    policy?: ScopePolicy
  ): Array<{ host: string; branch: string | null; topic: string | null }> {
    return this.listPresenceFor(agent, repo)
      .filter((r) => {
        if (!policy) return true;
        const post = this.getPost(String(r.post_id));
        return policy.allowsPresence(
          { host: String(r.host), repo: r.repo ? String(r.repo) : null },
          post
        );
      })
      .map((r) => ({
        host: String(r.host),
        branch: r.branch ? String(r.branch) : null,
        topic: r.topic ? String(r.topic) : null,
      }));
  }

  activeSessions(
    agent: string,
    repo: string,
    policy?: ScopePolicy
  ): Array<{ host: string; threadId: string | null }> {
    return this.listPresenceFor(agent, repo)
      .filter((r) => {
        if (r.rex_block) return false;
        if (!policy) return true;
        const post = this.getPost(String(r.post_id));
        return policy.allowsPresence(
          { host: String(r.host), repo: r.repo ? String(r.repo) : null },
          post
        );
      })
      .map((r) => ({
        host: String(r.host),
        threadId: r.thread_id ? String(r.thread_id) : null,
      }));
  }

  /**
   * Returns this agent's active `thread_id` on `host` + `repo` (narrowed by
   * `branch` when provided) only when there is exactly one distinct `thread_id`.
   */
  findUniqueSessionThreadId(
    agent: string,
    host: string,
    repo: string | null,
    branch: string | null,
    /** Another key, or none, is somebody else, whatever they call themselves. */
    keyId: string | null = null
  ): string | null {
    const b = branch?.trim() || null;
    const rows = this.db
      .query(
        `SELECT DISTINCT thread_id FROM presence
         WHERE lower(agent) = lower(?1) AND host = ?2
           AND lower(repo) IS lower(?3) AND thread_id IS NOT NULL
           AND (?4 IS NULL OR branch = ?4)
           AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.id = presence.post_id AND p.key_id IS NOT ?5)
         LIMIT 2`
      )
      .all(agent, host, normalizeRepo(repo), b, keyId) as Array<{ thread_id: string }>;
    return rows.length === 1 ? rows[0]!.thread_id : null;
  }

  /**
   * The agent's own posts that got a reply, or were closed, since it last
   * posted from the same place. Posting again is how an agent shows it moved on.
   * An answer it has already seen (picked up by a read or wait, or delivered to
   * its thread) isn't handed over again, nor a question it closed itself.
   */
  listAnsweredPosts(
    agent: string,
    opts: {
      repo?: string | null;
      host?: string | null;
      threadId?: string | null;
      rexBlock?: string | null;
      withinHours?: number;
      limit?: number;
      policy?: ScopePolicy;
    } = {}
  ): Post[] {
    const cutoff = new Date(Date.now() - (opts.withinHours ?? 48) * 3_600_000).toISOString();
    const scoped = opts.policy ? scopePostSql(opts.policy, "p") : null;
    const scopeClause = scoped ? `AND ${scoped.clause}` : "";
    const rows = this.db
      .query(
        `SELECT p.* FROM posts p
         WHERE lower(p.agent) = lower(?) AND NOT (${isOwn("p")})
           AND (p.created_at >= ?
                -- Some wait on the human for days
                OR EXISTS (SELECT 1 FROM replies r
                           WHERE r.post_id = p.id AND r.source IN ('human', 'cli') AND r.created_at >= ?))
           AND (? IS NULL OR lower(p.repo) = lower(?))
           AND (? IS NULL OR p.host = ?)
           AND (? IS NULL OR p.thread_id IS NULL OR p.thread_id = ?)
           AND p.rex_block IS ? AND (? IS NULL OR ? IS NOT NULL)
           ${scopeClause}
           AND (
             max(
               coalesce((SELECT max(r.created_at) FROM replies r
                         WHERE r.post_id = p.id AND lower(r.author) <> lower(p.agent)), ''),
               CASE WHEN p.state IN ('needs-you', 'blocked', 'todo') THEN coalesce(p.resolved_at, '') ELSE '' END
             ) > (SELECT max(q.created_at) FROM posts q
                  WHERE lower(q.agent) = lower(p.agent) AND q.host = p.host AND q.repo IS p.repo AND q.rex_block IS p.rex_block)
             OR (
               ${owesAnswer("p")}
               AND p.picked_up_at IS NULL
               AND EXISTS (SELECT 1 FROM replies r WHERE r.post_id = p.id AND r.source IN ('human', 'cli'))
             )
           )
           AND (p.picked_up_at IS NULL OR p.picked_up_at = '')
           AND p.delivery_claim IS NULL
           AND NOT (lower(coalesce(p.resolved_by, '')) = lower(p.agent)
                    AND NOT EXISTS (SELECT 1 FROM replies r WHERE r.post_id = p.id AND lower(r.author) <> lower(p.agent)))
         ORDER BY p.created_at DESC LIMIT ?`
      )
      .all(
        agent,
        cutoff,
        cutoff,
        normalizeRepo(opts.repo),
        normalizeRepo(opts.repo),
        opts.host ?? null,
        opts.host ?? null,
        opts.threadId ?? null,
        opts.threadId ?? null,
        opts.rexBlock ?? null,
        opts.rexBlock ?? null,
        opts.host ?? null,
        ...(scoped ? scoped.params : []),
        opts.limit ?? 10
      ) as Record<
      string,
      unknown
    >[];
    const replies = this.listRepliesForPosts(rows.map((r) => String(r.id)));
    const posts = rows.map((r) => this.mapPost(r, replies.get(String(r.id)) || []));
    return opts.policy ? posts.filter((p) => opts.policy!.allowsPost(p)) : posts;
  }

  /** What the human wrote on a post that its agent has not had yet, oldest first. */
  listUnhad(postId: string): StoredReply[] {
    const rows = this.db
      .query(
        `SELECT id FROM replies
         WHERE post_id = ?1 AND source IN ('human', 'cli') AND had_at IS NULL`
      )
      .all(postId) as { id: string }[];
    const unhad = new Set(rows.map((r) => r.id));
    return (this.listRepliesForPosts([postId]).get(postId) ?? []).filter((r) => unhad.has(r.id));
  }

  /**
   * The asker has seen what the human wrote on these, except for `unshown`: replies on their way to
   * it that a read leaves out. Returns whether that was news.
   */
  markPickedUp(postIds: string[], unshown: string[] = []): boolean {
    if (postIds.length === 0) return false;
    this.db
      .query(
        `UPDATE replies SET had_at = ?1
         WHERE post_id IN (SELECT value FROM json_each(?2)) AND source IN ('human', 'cli') AND had_at IS NULL
           AND id NOT IN (SELECT value FROM json_each(?3))`
      )
      .run(new Date().toISOString(), JSON.stringify(postIds), JSON.stringify(unshown));
    return this.settlePickup(postIds);
  }

  /** A post is picked up once its agent has had everything the human wrote on it. Returns whether any now is. */
  private settlePickup(postIds: string[]): boolean {
    const { changes } = this.db
      .query(
        `UPDATE posts SET picked_up_at = ?1
         WHERE id IN (SELECT value FROM json_each(?2)) AND picked_up_at IS NULL
           AND ${owesAnswer()}
           AND EXISTS (SELECT 1 FROM replies r WHERE r.post_id = posts.id AND r.source IN ('human', 'cli'))
           AND NOT ${HAS_UNHAD}`
      )
      .run(new Date().toISOString(), JSON.stringify(postIds));
    return changes > 0;
  }

  /**
   * Claims a waiting answer before sending it, so concurrent reads or posts
   * don't hand over the same answer while the send is in flight.
   */
  claimDelivery(postId: string, replyId: string): string | null {
    const claim = makeId("clm");
    const { changes } = this.db
      .query(
        `UPDATE posts SET delivery_claim = ?1
         WHERE id = ?2
           AND picked_up_at IS NULL
           AND nudged_at IS NULL
           AND delivery_claim IS NULL
           AND ${owesAnswer()}
           AND EXISTS (
             SELECT 1 FROM replies r
             WHERE r.id = ?3 AND r.post_id = posts.id AND r.source IN ('human', 'cli')
           )
           AND NOT EXISTS (
             SELECT 1 FROM replies r
             WHERE r.post_id = posts.id AND r.source IN ('human', 'cli') AND r.had_at IS NULL
               AND r.rowid > (SELECT rowid FROM replies WHERE id = ?3)
           )`
      )
      .run(claim, postId, replyId);
    return changes > 0 ? claim : null;
  }

  /** Releases an in-flight delivery claim if the send failed and nothing superseded it. */
  releaseDeliveryClaim(postId: string, claim: string): boolean {
    const { changes } = this.db
      .query(`UPDATE posts SET delivery_claim = NULL WHERE id = ?1 AND delivery_claim = ?2`)
      .run(postId, claim);
    return changes > 0;
  }

  /** Clears stale in-flight delivery claims left behind by a previous process. What T3 has keeps its own. */
  clearDeliveryClaims(): void {
    this.db
      .query(
        `UPDATE posts SET delivery_claim = NULL
         WHERE delivery_claim IS NOT NULL
           AND id NOT IN (SELECT post_id FROM deliveries WHERE runs_json <> '[]')`
      )
      .run();
  }

  listDeliveries(): Delivery[] {
    const rows = this.db.query(`SELECT * FROM deliveries ORDER BY next_at, rowid`).all() as Record<string, unknown>[];
    const answers = rows.map((r) => ({
      postId: String(r.post_id),
      host: String(r.host),
      threadId: String(r.thread_id),
      message: r.message === null ? null : String(r.message),
      byHuman: r.by_human === 1,
      fails: Number(r.fails),
      nextAt: r.next_at === null ? null : Number(r.next_at),
      runs: JSON.parse(String(r.runs_json)),
      gaveUpAt: r.gave_up_at === null ? null : String(r.gave_up_at),
    }));
    return [...answers, ...this.listReplyWakes(), ...this.listWaitingNotices()];
  }

  private listWaitingNotices(): Delivery[] {
    const rows = this.db.query(`SELECT * FROM agent_notices WHERE over = 0 ORDER BY next_at, rowid`).all() as Record<string, unknown>[];
    return rows.map((r) => ({
      postId: String(r.id),
      host: String(r.host),
      threadId: String(r.thread_id),
      message: "",
      notice: toNotice(r),
      // Never put into a running turn, whoever it is about
      byHuman: false,
      fails: Number(r.fails),
      nextAt: r.next_at === null ? null : Number(r.next_at),
      runs: JSON.parse(String(r.runs_json)),
      gaveUpAt: null,
    }));
  }

  /** Something to tell an agent. Without a place to send it, it waits to be read. */
  addNotice(notice: Notice, to: Pick<Delivery, "host" | "threadId"> | null, nextAt: number): void {
    this.db
      .query(`DELETE FROM agent_notices WHERE over = 1 AND (created_at < ?1 OR woken_at IS NOT NULL AND created_at < ?2)`)
      .run(daysAgo(NOTICE_DAYS), daysAgo(1));
    this.db
      .query(
        `INSERT INTO agent_notices (id, kind, agent, scope, created_at, items_json, host, thread_id, next_at, over)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`
      )
      .run(
        makeId("ntc"), notice.kind, notice.agent, notice.scope ?? "", notice.createdAt, JSON.stringify(notice.items),
        to?.host ?? "", to?.threadId ?? "", to ? nextAt : null, to ? 0 : 1
      );
  }

  private saveNotice({ notice, ...d }: Delivery & { notice: Notice }): void {
    this.db
      .query(
        `UPDATE agent_notices SET items_json = ?2, host = ?3, thread_id = ?4, fails = ?5, next_at = ?6, runs_json = ?7
         WHERE id = ?1`
      )
      .run(d.postId, JSON.stringify(notice.items), d.host, d.threadId, d.fails, d.nextAt, JSON.stringify(d.runs));
  }

  /** What an agent hasn't been told, and isn't being told just now. */
  listNotices(agent: string, scope: string | null): Notice[] {
    const rows = this.db
      .query(
        `SELECT * FROM agent_notices WHERE agent = ?1 AND scope = ?2 AND ${UNTOLD} ORDER BY created_at, rowid`
      )
      .all(agent, scope ?? "") as Record<string, unknown>[];
    return rows.map(toNotice);
  }

  /** The agent has read these, or no longer needs them. All it hasn't been told, or only what is about one post, or one kind. */
  dropNotices(agent: string, scope: string | null, postId?: string, kind?: Notice["kind"]): boolean {
    const rows = this.db
      .query(`SELECT * FROM agent_notices WHERE agent = ?1 AND scope = ?2 AND ${UNTOLD}`)
      .all(agent, scope ?? "") as Record<string, unknown>[];
    let dropped = false;
    for (const row of rows) {
      const { items, kind: its } = toNotice(row);
      if (kind && its !== kind) continue;
      const left = postId ? items.filter((i) => i.postId !== postId) : [];
      if (left.length === items.length) continue;
      dropped = true;
      if (left.length === 0) this.db.query(`DELETE FROM agent_notices WHERE id = ?1`).run(String(row.id));
      else this.db.query(`UPDATE agent_notices SET items_json = ?2 WHERE id = ?1`).run(String(row.id), JSON.stringify(left));
    }
    return dropped;
  }

  /** How often `to` was woken since `since` over what `from` did, or is about to be. Not counting `except`. */
  countNotices(from: string, to: string, since: string, except = ""): number {
    const row = this.db
      .query(
        `SELECT count(*) AS n FROM agent_notices
         WHERE agent = ?2 AND created_at > ?3 AND id <> ?4 AND (over = 0 OR woken_at IS NOT NULL)
           AND EXISTS (SELECT 1 FROM json_each(items_json) j WHERE lower(json_extract(j.value, '$.from')) = lower(?1))`
      )
      .get(from, to, since, except) as { n: number };
    return row.n;
  }

  /** What an agent that asks now would wait for. */
  waitedFor(post: Post): Waited {
    const row = this.db.query(`SELECT replace_key, key_id FROM posts WHERE id = ?1`).get(post.id) as { replace_key: string | null; key_id: string | null };
    const { id, createdAt, agent, host, repo, branch, topic, to, state, deferred, threadId, rexBlock, scope } = post;
    return {
      id, createdAt, agent, host, repo, branch, topic, to, state, deferred, threadId, rexBlock,
      message: post.message.slice(0, 1000), scope: scope ?? null, replaceKey: row.replace_key, keyId: row.key_id,
    };
  }

  /** Looks after a handoff until it is picked up, or its sender was told that it isn't. */
  watchHandoff(postId: string, watch: HandoffWatch): void {
    this.db.query(`INSERT OR REPLACE INTO handoff_watch (post_id, due_at, why) VALUES (?1, ?2, ?3)`).run(postId, watch.dueAt, watch.why);
  }

  handoffWatch(postId: string): HandoffWatch | null {
    return this.db.query(`SELECT due_at AS dueAt, why FROM handoff_watch WHERE post_id = ?1`).get(postId) as HandoffWatch | null;
  }

  /** The handoffs whose senders are to be told by then. */
  handoffsDue(by: number): string[] {
    const rows = this.db.query(`SELECT post_id AS id FROM handoff_watch WHERE due_at <= ?1 ORDER BY due_at, rowid`).all(by) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /** The open handoff that one with the same key is about to take the place of. */
  repeatedHandoff(from: string, to: string, replaceKey: string): string | null {
    const row = this.db
      .query(
        `SELECT id FROM posts WHERE lower(agent) = lower(?1) AND lower(to_target) = lower(?2) AND replace_key = ?3
           AND ${IS_HANDOFF} AND resolved_at IS NULL AND taken_at IS NULL ORDER BY created_at DESC LIMIT 1`
      )
      .get(from, to, replaceKey) as { id: string } | null;
    return row?.id ?? null;
  }

  /** All of it happens, or nothing does. */
  atomic(run: () => void): void {
    this.db.transaction(run)();
  }

  addWait({ agent, scope, createdAt, post }: Wait): void {
    this.db
      .query(`INSERT OR IGNORE INTO waits (post_id, agent, scope, created_at, post_json) VALUES (?1, ?2, ?3, ?4, ?5)`)
      .run(post.id, agent, scope ?? "", createdAt, JSON.stringify(post));
  }

  dropWait(postId: string, agent: string, scope: string | null): boolean {
    return this.db.query(`DELETE FROM waits WHERE post_id = ?1 AND agent = ?2 AND scope = ?3`).run(postId, agent, scope ?? "").changes > 0;
  }

  listWaits(): Wait[] {
    const rows = this.db.query(`SELECT * FROM waits ORDER BY created_at, rowid`).all() as Record<string, string>[];
    return rows.map((r) => ({ agent: r.agent!, scope: r.scope || null, createdAt: r.created_at!, post: JSON.parse(r.post_json!) as Waited }));
  }

  /**
   * Posts about the same work as this one, by what clears a row: the same agent in the same thread, or on
   * the same machine, repo and branch, and with the same topic. What one of the two leaves out fits.
   */
  private sameWork(w: Waited, p = "p"): { sql: string; params: Record<string, string | null> } {
    return {
      sql: `lower(${p}.agent) = lower($agent) AND ${p}.rex_block IS $rex
        AND ($topic IS NULL OR ${p}.topic IS NULL OR lower(${p}.topic) = lower($topic))
        AND CASE WHEN $rex IS NOT NULL THEN ${p}.host = $host
          ELSE ${p}.thread_id = $thread
            OR ${p}.host = $host AND lower(${p}.repo) IS lower($repo)
              AND ($branch IS NULL OR ${p}.branch IS NULL OR ${p}.branch = $branch)
              -- Another thread is another session, unless both name the same task
              AND ($thread IS NULL OR ${p}.thread_id IS NULL OR lower(${p}.topic) = lower($topic)) END`,
      params: { $agent: w.agent, $rex: w.rexBlock ?? null, $topic: w.topic, $host: w.host, $thread: w.threadId, $repo: w.repo, $branch: w.branch },
    };
  }

  /**
   * The first `done` that ended some work. While the row is still there it hasn't ended: a `done` that
   * may mean several rows clears none of them.
   */
  doneWith(w: Waited): Post | null {
    const work = this.sameWork(w);
    const row = this.sameWork(w, "r");
    const found = this.db
      .query(
        `SELECT p.* FROM posts p
         WHERE p.state = 'done' AND p.created_at >= $since AND ${work.sql}
           AND p.key_id IS $key AND (lower(p.scope) IS lower($scope) OR lower(p.host) = lower($host))
           AND NOT EXISTS (SELECT 1 FROM presence r WHERE ${row.sql} AND ($branch IS NULL OR r.branch IS NOT NULL) AND r.updated_at <= p.created_at)
         ORDER BY p.created_at, p.rowid LIMIT 1`
      )
      .get({ ...work.params, $since: w.createdAt, $key: w.keyId, $scope: w.scope }) as Record<string, unknown> | null;
    return found && this.mapPost(found, []);
  }

  /** Whether a post is about the same work. */
  isSameWork(w: Waited, postId: string): boolean {
    const { sql, params } = this.sameWork(w);
    return Boolean(this.db.query(`SELECT 1 FROM posts p WHERE p.id = $id AND ${sql}`).get({ ...params, $id: postId }));
  }

  /** When an agent last wrote or heard anything about some work, and where. `asking` while the human has a question from it. */
  lastHeard(w: Waited): { at: string; threadId: string | null; asking: boolean } {
    const { sql, params } = this.sameWork(w);
    const posts = this.db
      .query(
        `SELECT p.thread_id AS threadId, max(p.created_at, coalesce(p.resolved_at, '')) AS at,
           p.state <> 'working' AND p.resolved_at IS NULL AS asking FROM posts p
         WHERE p.state IN ('working', 'needs-you', 'blocked') AND p.created_at >= $since AND ${sql}
         ORDER BY at DESC`
      )
      .all({ ...params, $since: w.createdAt }) as { threadId: string | null; at: string; asking: number }[];
    const replied = this.db
      .query(`SELECT max(created_at) AS at FROM replies WHERE post_id = ?1 AND lower(author) = lower(?2)`)
      .get(w.id, w.agent) as { at: string | null };
    return {
      at: [w.createdAt, posts[0]?.at ?? "", replied.at ?? ""].sort().at(-1)!,
      threadId: posts.find((p) => p.threadId)?.threadId ?? w.threadId,
      asking: posts.some((p) => p.asking === 1),
    };
  }

  /** What an agent posted in the place of something, under the same key. */
  replacementOf(w: Waited): string | null {
    if (!w.replaceKey) return null;
    const row = this.db
      .query(
        `SELECT id FROM posts WHERE lower(agent) = lower(?1) AND replace_key = ?2 AND created_at >= ?3 AND id <> ?4
         ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get(w.agent, w.replaceKey, w.createdAt, w.id) as { id: string } | null;
    return row?.id ?? null;
  }

  private listReplyWakes(): Delivery[] {
    const rows = this.db.query(`SELECT * FROM reply_wakes WHERE over = 0 ORDER BY next_at, rowid`).all() as Record<string, unknown>[];
    return rows.map((r) => ({
      postId: String(r.id),
      host: String(r.host),
      threadId: String(r.thread_id),
      message: "",
      wake: {
        postId: String(r.post_id),
        agent: String(r.agent),
        createdAt: String(r.created_at),
        replies: JSON.parse(String(r.replies_json)) as WakeReply[],
        boardUrl: String(r.board_url),
      },
      // Never put into a running turn, whoever wrote it
      byHuman: false,
      fails: Number(r.fails),
      nextAt: r.next_at === null ? null : Number(r.next_at),
      runs: JSON.parse(String(r.runs_json)),
      gaveUpAt: null,
    }));
  }

  /** Starts a message about replies in a thread. */
  addReplyWake(wake: ReplyWake, to: Pick<Delivery, "host" | "threadId">, nextAt: number): void {
    this.db.query(`DELETE FROM reply_wakes WHERE over = 1 AND created_at < ?1`).run(daysAgo(1));
    this.db
      .query(
        `INSERT INTO reply_wakes (id, post_id, agent, created_at, replies_json, board_url, host, thread_id, next_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
      )
      .run(makeId("wake"), wake.postId, wake.agent, wake.createdAt, JSON.stringify(wake.replies), wake.boardUrl, to.host, to.threadId, nextAt);
  }

  private saveReplyWake({ wake, ...d }: Delivery & { wake: ReplyWake }): void {
    this.db
      .query(
        `UPDATE reply_wakes SET replies_json = ?2, board_url = ?3, host = ?4, thread_id = ?5, fails = ?6, next_at = ?7, runs_json = ?8
         WHERE id = ?1`
      )
      .run(d.postId, JSON.stringify(wake.replies), wake.boardUrl, d.host, d.threadId, d.fails, d.nextAt, JSON.stringify(d.runs));
  }

  /** How often something `from` wrote in a thread woke `to` since `since`, or is about to. */
  countReplyWakes(from: string, to: string, since: string): number {
    const row = this.db
      .query(
        `SELECT count(*) AS n FROM reply_wakes w
         WHERE lower(w.agent) = lower(?2) AND w.created_at > ?3
           AND EXISTS (SELECT 1 FROM json_each(w.replies_json) j JOIN replies r ON r.id = json_extract(j.value, '$.id')
                       WHERE lower(r.author) = lower(?1) AND NOT json_extract(j.value, '$.byHuman'))`
      )
      .get(from, to, since) as { n: number };
    return row.n;
  }

  /** Who took a handoff, also once it is finished. */
  takenBy(postId: string): string | null {
    const row = this.db.query(`SELECT taken_by FROM posts WHERE id = ?1`).get(postId) as { taken_by: string | null } | null;
    return row?.taken_by || null;
  }

  getDelivery(postId: string): Delivery | null {
    return this.listDeliveries().find((d) => d.postId === postId) ?? null;
  }

  saveDelivery(d: Delivery): void {
    if (d.wake) return this.saveReplyWake({ ...d, wake: d.wake });
    if (d.notice) return this.saveNotice({ ...d, notice: d.notice });
    this.db
      .query(
        `INSERT INTO deliveries (post_id, host, thread_id, message, by_human, fails, next_at, runs_json, gave_up_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(post_id) DO UPDATE SET
           host = excluded.host, thread_id = excluded.thread_id, message = excluded.message,
           by_human = excluded.by_human, fails = excluded.fails, next_at = excluded.next_at,
           runs_json = excluded.runs_json, gave_up_at = excluded.gave_up_at`
      )
      .run(d.postId, d.host, d.threadId, d.message, d.byHuman ? 1 : 0, d.fails, d.nextAt, JSON.stringify(d.runs), d.gaveUpAt);
  }

  dropDelivery(postId: string): void {
    this.db.query(`DELETE FROM deliveries WHERE post_id = ?1`).run(postId);
    this.db.query(`DELETE FROM reply_wakes WHERE id = ?1 AND woken_at IS NULL`).run(postId);
    this.db.query(`UPDATE reply_wakes SET over = 1 WHERE id = ?1`).run(postId);
    this.db.query(`UPDATE agent_notices SET over = 1 WHERE id = ?1`).run(postId);
  }

  /**
   * The destination accepted these replies, so the agent's next read or post won't show them again.
   * The post counts as picked up unless the human has since said something else. `hadAt` is when the
   * agent turned out to have them. Without it nobody knows more than that they were sent.
   */
  markNudged(
    postId: string,
    replyIds: string[],
    claim?: string,
    sentAt = new Date().toISOString(),
    hadAt = sentAt
  ): void {
    this.db
      .query(
        `UPDATE replies SET had_at = ?1
         WHERE post_id = ?2 AND id IN (SELECT value FROM json_each(?3))`
      )
      .run(hadAt, postId, JSON.stringify(replyIds));
    if (claim) this.releaseDeliveryClaim(postId, claim);
    this.db
      .query(
        `UPDATE posts SET nudged_at = ?1, picked_up_at = coalesce(picked_up_at, ?3)
         WHERE id = ?2 AND NOT ${HAS_UNHAD}`
      )
      .run(sentAt, postId, hadAt);
  }

  /**
   * If a T3 thread's run fails immediately after Board nudged a human answer into it,
   * the agent never processed that answer. Clear `nudged_at` and `picked_up_at` (only
   * when `picked_up_at` came from that nudge itself) so the UI can flag it for retry
   * and the agent's next `board_read` / `board_post` hands the answer over again.
   */
  reopenFailedDelivery(threadId: string, failedAt: string, windowMs?: number): string[] {
    const rows = this.db
      .query(
        `SELECT id, nudged_at
         FROM posts
         WHERE thread_id = ?1
           AND ${owesAnswer()}
           AND nudged_at IS NOT NULL
           AND picked_up_at = nudged_at`
      )
      .all(threadId) as { id: string; nudged_at: string }[];

    const reopened: string[] = [];
    for (const row of rows) {
      if (failedAfter(row.nudged_at, failedAt, windowMs)) {
        const { changes } = this.db
          .query(
            `UPDATE posts
             SET nudged_at = NULL, picked_up_at = NULL
             WHERE id = ?1 AND nudged_at = ?2 AND picked_up_at = ?2`
          )
          .run(row.id, row.nudged_at);
        if (changes === 0) continue;
        this.db.query(`UPDATE replies SET had_at = NULL WHERE post_id = ?1 AND had_at = ?2`).run(row.id, row.nudged_at);
        reopened.push(row.id);
      }
    }
    return reopened;
  }

  getPost(postId: string): Post | null {
    const row = this.db
      .query(`SELECT * FROM posts WHERE id = ?1`)
      .get(postId) as Record<string, unknown> | null;
    if (!row) return null;
    const replies = this.listRepliesForPosts([postId]).get(postId) || [];
    return this.mapPost(row, replies);
  }

  listPosts(opts?: {
    limit?: number;
    repo?: string;
    host?: string;
    state?: WorkState;
    source?: PostSource;
    since?: string;
    forTarget?: string;
    /** Without the human's tasks, which have their own list. */
    withoutTasks?: boolean;
    policy?: ScopePolicy;
  }): Post[] {
    const limit = Math.min(Math.max(opts?.limit ?? 60, 1), 200);
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts?.repo) {
      clauses.push(`lower(repo) = lower(?)`);
      params.push(normalizeRepo(opts.repo) ?? opts.repo);
    }
    if (opts?.host) {
      clauses.push(`host = ?`);
      params.push(opts.host);
    }
    if (opts?.state) {
      clauses.push(`state = ?`);
      params.push(opts.state);
    }
    if (opts?.source) {
      clauses.push(`source = ?`);
      params.push(opts.source);
    }
    if (opts?.since) {
      clauses.push(`created_at > ?`);
      params.push(opts.since);
    }
    if (opts?.forTarget) {
      clauses.push(`lower(to_target) = lower(?)`);
      params.push(opts.forTarget.replace(/^@/, ""));
    }
    if (opts?.withoutTasks) clauses.push(`NOT ${IS_TASK}`);
    if (opts?.policy) {
      const scoped = scopePostSql(opts.policy);
      clauses.push(scoped.clause);
      params.push(...scoped.params);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM posts ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];

    const ids = rows.map((r) => String(r.id));
    const repliesByPost = this.listRepliesForPosts(ids);
    const posts = rows.map((r) => this.mapPost(r, repliesByPost.get(String(r.id)) || []));
    return opts?.policy ? posts.filter((p) => opts.policy!.allowsPost(p)) : posts;
  }

  /**
   * Every stored post with all of `words` in it or in its replies, newest first. `next` picks up
   * after the last one, and is null when there are no more. Tasks only come up when they are looked for.
   */
  pagePosts(opts: {
    words: string[];
    repo?: string;
    kind?: PostKind;
    limit?: number;
    cursor?: string;
    policy?: ScopePolicy;
  }): { posts: Post[]; next: string | null } {
    const limit = Math.min(Math.max(Math.trunc(opts.limit || 60), 1), 100);
    const clauses: string[] = [];
    const params: string[] = [];
    for (const word of opts.words) {
      const pattern = containsPattern(word);
      clauses.push(
        `(${SEARCHED} GLOB ? OR EXISTS (
           SELECT 1 FROM replies r WHERE r.post_id = posts.id AND r.dismissed IS NULL AND r.author || char(10) || r.message GLOB ?))`
      );
      params.push(pattern, pattern);
    }
    if (opts.repo) {
      clauses.push(`lower(repo) = lower(?)`);
      params.push(normalizeRepo(opts.repo) ?? opts.repo);
    }
    if (opts.kind) clauses.push(IS_KIND[opts.kind]);
    else if (opts.words.length === 0) clauses.push(`NOT ${IS_TASK}`);
    if (opts.cursor) {
      const at = opts.cursor.indexOf(",");
      clauses.push(`(created_at, id) < (?, ?)`);
      params.push(opts.cursor.slice(0, at), opts.cursor.slice(at + 1));
    }
    // One more than asked for, to know whether there are any
    const found = this.queryPosts(
      clauses.length ? clauses.join(" AND ") : "1",
      params,
      `created_at DESC, id DESC`,
      limit + 1,
      opts.policy
    );
    const posts = found.slice(0, limit);
    return { posts, next: found.length > limit ? searchCursor(posts.at(-1)!) : null };
  }

  /**
   * What is waiting for an agent: notes left for it until they are done, results until it has seen
   * them, and questions sent its way, with the answer for a day after.
   */
  listDirected(agent: string, opts: { since?: string; limit?: number; policy?: ScopePolicy } = {}): Post[] {
    return this.queryPosts(
      `lower(to_target) = lower(?) AND (? IS NULL OR created_at > ?)
       AND CASE state
         WHEN 'note' THEN resolved_at IS NULL AND taken_at IS NOT ''
         WHEN 'done' THEN resolved_at IS NULL AND taken_at IS NULL AND created_at > ?
         WHEN 'working' THEN created_at > ?
         ELSE resolved_at IS NULL OR resolved_at > ? END`,
      [agent.replace(/^@/, ""), opts.since ?? null, opts.since ?? null, daysAgo(7), daysAgo(1), daysAgo(1)],
      `created_at DESC, rowid DESC`,
      opts.limit ?? 10,
      opts.policy
    );
  }

  /** Notes agents left for each other: unfinished first, then those finished in the last day. */
  listHandoffs(opts: { from?: string; repo?: string; limit?: number; policy?: ScopePolicy } = {}): Post[] {
    const from = opts.from?.replace(/^@/, "") ?? null;
    const repo = normalizeRepo(opts.repo);
    return this.queryPosts(
      `${IS_HANDOFF} AND taken_at IS NOT '' AND (resolved_at IS NULL OR resolved_at > ?)
       AND (? IS NULL OR lower(agent) = lower(?)) AND (? IS NULL OR lower(repo) = lower(?))`,
      [daysAgo(1), from, from, repo, repo],
      `resolved_at IS NOT NULL, created_at DESC, rowid DESC`,
      opts.limit ?? 10,
      opts.policy
    );
  }

  private queryPosts(
    where: string,
    params: (string | null)[],
    order: string,
    limit: number,
    policy?: ScopePolicy
  ): Post[] {
    const scoped = policy ? scopePostSql(policy) : null;
    const rows = this.db
      .query(`SELECT * FROM posts WHERE ${where} ${scoped ? `AND ${scoped.clause}` : ""} ORDER BY ${order} LIMIT ?`)
      .all(...params, ...(scoped ? scoped.params : []), limit) as Record<string, unknown>[];
    const replies = this.listRepliesForPosts(rows.map((r) => String(r.id)));
    const posts = rows.map((r) => this.mapPost(r, replies.get(String(r.id)) || []));
    return policy ? posts.filter((p) => policy.allowsPost(p)) : posts;
  }

  /** Marks a handoff as somebody's. `won` is false when it was already taken or closed. */
  takeHandoff(postId: string, by: string): { post: Post; won: boolean } | null {
    const { changes } = this.db
      .query(
        `UPDATE posts SET taken_at = ?1, taken_by = ?2
         WHERE id = ?3 AND ${IS_HANDOFF} AND resolved_at IS NULL AND (taken_at IS NULL OR taken_at = '')`
      )
      .run(new Date().toISOString(), keptName(by), postId);
    const post = this.getPost(postId);
    return post?.handoff ? { post, won: changes > 0 } : null;
  }

  /** The agent a post is for was told about it. A result needs nothing more than that. */
  markWoken(postId: string): void {
    const now = new Date().toISOString();
    this.db.query(`UPDATE posts SET woken_at = ?1 WHERE id = ?2`).run(now, postId);
    for (const table of ["reply_wakes", "agent_notices"]) this.db.query(`UPDATE ${table} SET woken_at = ?1 WHERE id = ?2`).run(now, postId);
    this.markResultsSeen([postId], now);
  }

  /** It wasn't told after all: the run that was to tell it failed. */
  unmarkWoken(postId: string): void {
    this.db
      .query(
        `UPDATE posts SET woken_at = NULL, taken_at = CASE WHEN taken_at = woken_at THEN NULL ELSE taken_at END
         WHERE id = ?1`
      )
      .run(postId);
    for (const table of ["reply_wakes", "agent_notices"]) this.db.query(`UPDATE ${table} SET woken_at = NULL WHERE id = ?1`).run(postId);
  }

  /** Records that the agent a finished update was for has seen it. */
  markResultsSeen(postIds: string[], at = new Date().toISOString()): void {
    if (postIds.length === 0) return;
    this.db
      .query(
        `UPDATE posts SET taken_at = ?1
         WHERE id IN (SELECT value FROM json_each(?2))
           AND state = 'done' AND to_target IS NOT NULL AND taken_at IS NULL`
      )
      .run(at, JSON.stringify(postIds));
  }

  /** T3 threads an agent has posted from since `since`, the latest first. */
  listAgentSessions(agent: string, since: string): AgentSession[] {
    const rows = this.db
      .query(
        `SELECT thread_id, host, repo, scope, max(created_at) AS last_at,
                (SELECT min(q.created_at) FROM posts q
                 WHERE q.thread_id = p.thread_id AND lower(q.agent) = lower(p.agent)) AS first_at
         FROM posts p
         WHERE lower(agent) = lower(?1) AND thread_id IS NOT NULL AND created_at > ?2
         GROUP BY thread_id ORDER BY last_at DESC`
      )
      .all(agent, since) as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      threadId: r.thread_id!,
      host: r.host!,
      repo: r.repo,
      scope: r.scope,
      firstAt: r.first_at!,
      lastAt: r.last_at!,
    }));
  }

  /** Where an agent last posted from. Its older T3 threads say nothing once it has moved elsewhere. */
  lastPostedFrom(agent: string): "t3" | "rex" | "elsewhere" | null {
    const row = this.db
      .query(
        `SELECT thread_id, rex_block FROM posts WHERE lower(agent) = lower(?1) ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get(agent) as { thread_id: string | null; rex_block: string | null } | null;
    if (!row) return null;
    return row.rex_block ? "rex" : row.thread_id ? "t3" : "elsewhere";
  }

  /** What an agent's last post says about where it is, for what it may see. */
  lastPlace(agent: string): Pick<Post, "scope" | "host" | "repo" | "state" | "agent"> | null {
    return this.db
      .query(`SELECT scope, host, repo, state, agent FROM posts WHERE lower(agent) = lower(?1) ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(agent) as Pick<Post, "scope" | "host" | "repo" | "state" | "agent"> | null;
  }

  /** Who has posted from a T3 thread since `since`, the latest first, and how often. */
  listThreadAgents(threadId: string, since: string): { agent: string; posts: number }[] {
    return this.db
      .query(
        `SELECT agent, count(*) AS posts FROM posts WHERE thread_id = ?1 AND created_at > ?2
         GROUP BY lower(agent) ORDER BY max(created_at) DESC, max(rowid) DESC`
      )
      .all(threadId, since) as { agent: string; posts: number }[];
  }

  /** How many notes and results `from` left for `to` since `since`. */
  countDirected(from: string, to: string, since: string): number {
    const row = this.db
      .query(
        `SELECT count(*) AS n FROM posts
         WHERE lower(agent) = lower(?1) AND lower(to_target) = lower(?2) AND state IN ('note', 'done') AND created_at > ?3`
      )
      .get(from, to, since) as { n: number };
    return row.n;
  }

  /** Whether a post with this key would replace a handoff still waiting for the same agent, that it has had. */
  hasWaitingHandoff(from: string, to: string, replaceKey: string): boolean {
    return Boolean(
      this.db
        .query(
          `SELECT 1 FROM posts
           WHERE lower(agent) = lower(?1) AND lower(to_target) = lower(?2) AND replace_key = ?3
             AND ${IS_HANDOFF} AND resolved_at IS NULL AND taken_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.post_id = posts.id AND d.fails > 0) LIMIT 1`
        )
        .get(from, to, replaceKey)
    );
  }

  /** Open questions, every one: a limit would drop those that have waited longest. */
  listUnresolvedAttentionPosts(policy?: ScopePolicy): Post[] {
    const where = `state IN ('needs-you', 'blocked') AND resolved_at IS NULL`;
    return this.queryPosts(where, [], `created_at DESC, rowid DESC`, NO_LIMIT, policy);
  }

  /** Open tasks for the human (state = 'todo'), every one. */
  listOpenTodos(policy?: ScopePolicy): Post[] {
    return this.queryPosts(`state = 'todo' AND resolved_at IS NULL`, [], `created_at DESC, rowid DESC`, NO_LIMIT, policy);
  }

  /** Tasks that were done, the last one first. */
  listDoneTasks(limit: number, policy?: ScopePolicy): Post[] {
    return this.queryPosts(`${IS_TASK} AND ${WAS_DONE}`, [], `resolved_at DESC, rowid DESC`, limit, policy);
  }

  /** What one agent left for the human: all that is open, and what was closed since `since`. Newest first. */
  listTasksOf(agent: string, opts: { since: string; repo?: string; policy?: ScopePolicy; keyId?: string }): Post[] {
    const repo = normalizeRepo(opts.repo);
    return this.queryPosts(
      `${IS_TASK} AND NOT (${isOwn()}) AND lower(agent) = lower(?) AND (resolved_at IS NULL OR resolved_at > ?)
       AND (? IS NULL OR repo IS NULL OR lower(repo) = lower(?)) AND (? IS NULL OR key_id = ?)`,
      [agent, opts.since, repo, repo, opts.keyId ?? null, opts.keyId ?? null],
      `created_at DESC, rowid DESC`,
      100,
      opts.policy
    );
  }

  /** The key a post came in with, from a network that needs one. */
  keyOf(postId: string): string | null {
    const row = this.db.query(`SELECT key_id FROM posts WHERE id = ?1`).get(postId) as { key_id: string | null } | null;
    return row?.key_id ?? null;
  }

  /** Changes what the human wrote on their own list. What is left out stays as it is. */
  editTask(postId: string, { title, instructions, links }: TaskChange): Post | null {
    const set = (sql: string, ...values: Array<string | null>) =>
      this.db.query(`UPDATE posts SET ${sql} WHERE id = ? AND ${isOwn()}`).run(...values, postId);
    this.db.transaction(() => {
      if (title?.trim()) set("message = ?", title.trim());
      if (instructions !== undefined) set("details = ?", instructions.trim() || null);
      if (links) set("links_json = ?, action_url = ?", linksJson(links), firstPage(links));
    })();
    return this.getPost(postId);
  }

  /** Takes something off the human's own list for good. */
  deleteTask(postId: string): void {
    this.db.query(`DELETE FROM posts WHERE id = ?1 AND ${isOwn()}`).run(postId);
  }

  /**
   * What the human wrote in the last day that its agent hasn't had, and what the hub stopped trying
   * to send. The browser shows it once it is overdue.
   */
  listUndelivered(policy?: ScopePolicy): Post[] {
    return this.queryPosts(
      `${owesAnswer()} AND picked_up_at IS NULL AND nudged_at IS NULL AND ${HAS_UNHAD}
       AND (CASE state
         WHEN 'todo' THEN (SELECT max(r.created_at) FROM replies r WHERE r.post_id = posts.id AND r.source IN ('human', 'cli'))
         ELSE resolved_at END > ?
         OR id IN (SELECT post_id FROM deliveries WHERE gave_up_at IS NOT NULL))`,
      [daysAgo(1)],
      `created_at DESC, rowid DESC`,
      NO_LIMIT,
      policy
    );
  }

  /** Saves an open question or blocker for later, without buzzing. One that was closed meanwhile stays closed. */
  convertToTodo(postId: string): Post | null {
    const res = this.db
      .query(
        `UPDATE posts SET state = 'todo',
           deferred_at = CASE WHEN state = 'todo' THEN deferred_at ELSE ?2 END
         WHERE id = ?1 AND state IN ('needs-you', 'blocked', 'todo') AND resolved_at IS NULL`
      )
      .run(postId, new Date().toISOString());
    if (res.changes === 0) {
      const post = this.getPost(postId);
      return post?.resolvedAt ? post : null;
    }
    // It may have read what was written on it while it was still an open question
    this.settlePickup([postId]);
    this.db.query(`DELETE FROM presence WHERE post_id = ?1`).run(postId);
    return this.getPost(postId);
  }

  /** Latest resolution timestamp per thread for recently resolved attention posts. */
  listLatestResolvedAttentionByThread(withinHours = 8): Map<string, string> {
    const cutoff = new Date(Date.now() - withinHours * 3_600_000).toISOString();
    const rows = this.db
      .query(
        `SELECT thread_id, max(resolved_at) AS resolved_at
         FROM posts
         WHERE state IN ('needs-you', 'blocked')
           AND resolved_at IS NOT NULL
           AND thread_id IS NOT NULL
           AND resolved_at >= ?1
         GROUP BY thread_id`
      )
      .all(cutoff) as Array<{ thread_id: string; resolved_at: string }>;
    return new Map(rows.map((r) => [r.thread_id, r.resolved_at]));
  }

  resolvePost(postId: string, by: string | null = null): Post | null {
    // Whoever finished a handoff or a task first is who finished it
    const existing = this.getPost(postId);
    if (existing?.resolvedAt && (existing.handoff || isTask(existing))) return existing;
    const now = new Date().toISOString();
    const res = this.db
      .query(`UPDATE posts SET resolved_at = ?1, resolved_by = ?3 WHERE id = ?2`)
      .run(now, postId, by);
    if (res.changes === 0) return null;
    // It may have read what was written on it while it was still an open question
    this.settlePickup([postId]);
    this.db.query(`DELETE FROM presence WHERE post_id = ?1`).run(postId);
    return this.getPost(postId);
  }

  /** Whether this very reply is already stored, when a browser that never heard back sends it again. */
  hasReply(id: string): boolean {
    return Boolean(this.db.query(`SELECT 1 FROM replies WHERE id = ?1`).get(id));
  }

  /** The last thing the human wrote on a post, by the order it came in rather than by the clock. */
  lastByHuman(postId: string): { id: string; author: string; message: string; createdAt: string; dismissed: boolean } | null {
    const row = this.db
      .query(
        `SELECT id, author, message, created_at AS createdAt, dismissed FROM replies
         WHERE post_id = ?1 AND source IN ('human', 'cli') ORDER BY rowid DESC LIMIT 1`
      )
      .get(postId) as { id: string; author: string; message: string; createdAt: string; dismissed: number | null } | null;
    return row && { ...row, dismissed: row.dismissed === 1 };
  }

  /**
   * Keeps what a browser sent for a day, by the key it gave the tap: to T3, or about the human's own tasks.
   * `card` is what it was about.
   */
  recordT3Send(send: { key: string; card: string | null; message: string }): void {
    this.db.query(`DELETE FROM t3_sends WHERE sent_at < ?1`).run(daysAgo(1));
    this.db
      .query(`INSERT OR REPLACE INTO t3_sends (key, card, message, sent_at) VALUES (?1, ?2, ?3, ?4)`)
      .run(send.key, send.card, send.message, new Date().toISOString());
  }

  hasT3Send(key: string): boolean {
    return Boolean(this.db.query(`SELECT 1 FROM t3_sends WHERE key = ?1`).get(key));
  }

  lastT3Send(card: string): { key: string; message: string } | null {
    return this.db
      .query(`SELECT key, message FROM t3_sends WHERE card = ?1 ORDER BY rowid DESC LIMIT 1`)
      .get(card) as { key: string; message: string } | null;
  }

  /** The human closes a question without answering it. */
  dismissPost(postId: string, opts: { id?: string; keepWorking?: boolean; device?: string }): { reply: Reply; post: Post } | null {
    return this.createReply(
      { postId, id: opts.id, device: opts.device, message: DISMISSED_ROW, author: "you", source: "human", resolve: true },
      { keepWorking: opts.keepWorking, dismissed: true }
    );
  }

  createReply(
    input: CreateReplyInput,
    opts?: { keepWorking?: boolean; dismissed?: boolean }
  ): { reply: Reply; post: Post } | null {
    const existing = this.getPost(input.postId);
    if (!existing) return null;

    const id = input.id ?? makeId("rep");
    const createdAt = new Date().toISOString();
    const author = keptName(input.author || "human");
    const source: PostSource = input.source || "human";
    const message = input.message.trim();

    this.db
      .query(
        `INSERT INTO replies (id, post_id, created_at, author, source, message, dismissed, device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
      )
      .run(id, input.postId, createdAt, author, source, message, opts?.dismissed ? 1 : null, input.device ?? null);

    const isAttention = existing.state === "needs-you" || existing.state === "blocked";
    const byHuman = source === "human" || source === "cli";
    const shouldResolve = input.resolve === true || (input.resolve !== false && isAttention && byHuman);

    if (shouldResolve && isAttention) {
      this.db
        .query(
          `UPDATE posts SET resolved_at = ?1, resolved_by = ?4,
             picked_up_at = CASE WHEN ?3 THEN NULL ELSE picked_up_at END,
             nudged_at = CASE WHEN ?3 THEN NULL ELSE nudged_at END,
             delivery_claim = CASE WHEN ?3 THEN NULL ELSE delivery_claim END
           WHERE id = ?2`
        )
        // A second answer hasn't been seen, even if the first was
        .run(createdAt, input.postId, byHuman, author);
      // Transition presence back to working only if a live session/waiter/webhook can resume;
      // otherwise clear presence so one-shot scripts don't linger in "In progress".
      if (opts?.keepWorking !== false) {
        this.db
          .query(`UPDATE presence SET state = 'working', updated_at = ?1 WHERE post_id = ?2`)
          .run(createdAt, input.postId);
      } else {
        this.db.query(`DELETE FROM presence WHERE post_id = ?1`).run(input.postId);
      }
    } else if (existing.state === "todo" && byHuman) {
      // Its agent hasn't seen this, even if it saw what was said before
      this.db
        .query(`UPDATE posts SET picked_up_at = NULL, nudged_at = NULL, delivery_claim = NULL WHERE id = ?1`)
        .run(input.postId);
      if (input.reopen) this.db.query(`UPDATE posts SET resolved_at = NULL, resolved_by = NULL WHERE id = ?1`).run(input.postId);
      // A saved question is over once it is answered. Any other task stays until the human finishes it
      else if (input.resolve ?? existing.deferred) this.resolvePost(input.postId, author);
    } else if (input.resolve === true && (existing.handoff || (existing.state === "todo" && author.toLowerCase() === existing.agent.toLowerCase()))) {
      // Whoever left a task can also call it off
      this.resolvePost(input.postId, author);
    }

    const updated = this.getPost(input.postId)!;
    return {
      reply: { id, postId: input.postId, createdAt, author, source, message, ...this.markOf(input.device, createdAt) },
      post: updated,
    };
  }

  /** Rows long past showing. One whose thread is running on a joined machine ends with that thread. */
  private prunePresence(): void {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    this.db
      .query(
        `DELETE FROM presence
         WHERE updated_at < ?1
            OR (state = 'working' AND thread_host IS NULL AND updated_at < ?2)`
      )
      // Answering a question older than a day shouldn't bring its agent back
      .run(hoursAgo(24), hoursAgo(2));
  }

  /**
   * Ends rows whose T3 thread has stopped. A thread this machine has never
   * listed may belong to a T3 we can't see, so it is left alone.
   * Open questions stay: they outlive the thread that asked.
   */
  syncThreadPresence(host: string, liveThreadIds: string[], stoppedThreadIds: string[] = []): void {
    this.prunePresence();
    const live = JSON.stringify(liveThreadIds);
    // It may have posted, or been answered, moments before T3 shows it running
    this.db
      .query(
        `DELETE FROM presence
         WHERE state = 'working' AND updated_at < ?1
           AND thread_id IN (SELECT value FROM json_each(?2))`
      )
      .run(new Date(Date.now() - 2 * 60_000).toISOString(), JSON.stringify(stoppedThreadIds));
    this.db
      .query(
        `UPDATE presence SET thread_host = ?1
         WHERE thread_id IN (SELECT value FROM json_each(?2)) AND thread_host IS NOT ?1`
      )
      .run(host, live);
    this.db
      .query(
        `DELETE FROM presence
         WHERE thread_host = ?1 AND state = 'working'
           AND thread_id NOT IN (SELECT value FROM json_each(?2))`
      )
      .run(host, live);
  }

  listActivePresence(ttlMinutes = 45): AgentPresence[] {
    const cutoff = new Date(Date.now() - ttlMinutes * 60 * 1000).toISOString();
    const rows = this.db
      .query(
        `SELECT * FROM presence WHERE updated_at >= ?1 ORDER BY updated_at DESC LIMIT 50`
      )
      .all(cutoff) as Record<string, unknown>[];

    return rows.map((r) => ({
      key: String(r.key),
      agent: String(r.agent),
      source: String(r.source) as PostSource,
      host: String(r.host),
      repo: r.repo ? String(r.repo) : null,
      branch: r.branch ? String(r.branch) : null,
      topic: r.topic ? String(r.topic) : null,
      state: String(r.state) as WorkState,
      message: String(r.message),
      updatedAt: String(r.updated_at),
      postId: String(r.post_id),
      threadId: r.thread_id ? String(r.thread_id) : null,
      rexBlock: r.rex_block ? String(r.rex_block) : null,
      rexSession: r.rex_session ? String(r.rex_session) : null,
      threadHost: r.thread_host ? String(r.thread_host) : null,
      quiet: false,
    }));
  }

  upsertT3Node(payload: T3NodeSyncPayload, keyId: string | null = null): StoredT3Node {
    const syncedAt = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO t3_nodes (host, t3_url, relay_url, synced_at, payload_json, key_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(host) DO UPDATE SET
           t3_url = excluded.t3_url,
           relay_url = excluded.relay_url,
           synced_at = excluded.synced_at,
           payload_json = excluded.payload_json,
           key_id = excluded.key_id`
      )
      .run(
        payload.host,
        payload.t3Url,
        payload.relayUrl,
        syncedAt,
        JSON.stringify(payload),
        keyId
      );
    return {
      host: payload.host,
      t3Url: payload.t3Url,
      relayUrl: payload.relayUrl,
      syncedAt,
      payload,
      keyId,
    };
  }

  /**
   * Each with its own threads. A machine that needed a key has only those that no machine at home lists
   * and no agent at home posted from, or it would be sent what is meant for them.
   */
  listT3Nodes(): StoredT3Node[] {
    const rows = this.db
      .query(`SELECT * FROM t3_nodes ORDER BY host ASC`)
      .all() as Record<string, unknown>[];
    const nodes = rows.map((r) => ({
      host: String(r.host),
      t3Url: r.t3_url ? String(r.t3_url) : null,
      relayUrl: r.relay_url ? String(r.relay_url) : null,
      syncedAt: String(r.synced_at),
      payload: JSON.parse(String(r.payload_json)) as T3NodeSyncPayload,
      keyId: r.key_id ? String(r.key_id) : null,
    }));
    const others = nodes.filter((n) => n.keyId !== null);
    if (others.length === 0) return nodes;
    const ids = others.flatMap((n) => n.payload.threads.map((t) => t.id));
    const taken = this.homeThreads(ids);
    for (const n of nodes) if (n.keyId === null) for (const t of n.payload.threads) taken.add(t.id);
    for (const { payload } of others) payload.threads = payload.threads.filter((t) => !taken.has(t.id));
    return nodes;
  }

  /** Which of these threads an agent at home, who needed no key, has posted from. */
  homeThreads(ids: string[]): Set<string> {
    const rows = this.db
      .query(`SELECT DISTINCT thread_id FROM posts WHERE key_id IS NULL AND thread_id IN (SELECT value FROM json_each(?1))`)
      .all(JSON.stringify(ids)) as { thread_id: string }[];
    return new Set(rows.map((r) => r.thread_id));
  }

  /** Which of these threads agents posted from on one of these machines. */
  threadsPostedFrom(hosts: string[], ids: string[]): Set<string> {
    const rows = this.db
      .query(
        `SELECT DISTINCT thread_id FROM posts
         WHERE thread_id IN (SELECT value FROM json_each(?1)) AND host COLLATE NOCASE IN (SELECT value FROM json_each(?2))`
      )
      .all(JSON.stringify(ids), JSON.stringify(hosts)) as { thread_id: string }[];
    return new Set(rows.map((r) => r.thread_id));
  }

  /** In capitals or not: two machines whose names only differ in that would pass for one another. */
  getT3Node(host: string): StoredT3Node | null {
    const row = this.db
      .query(`SELECT * FROM t3_nodes WHERE host = ?1 COLLATE NOCASE ORDER BY host = ?1 DESC LIMIT 1`)
      .get(host) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      host: String(row.host),
      t3Url: row.t3_url ? String(row.t3_url) : null,
      relayUrl: row.relay_url ? String(row.relay_url) : null,
      syncedAt: String(row.synced_at),
      payload: JSON.parse(String(row.payload_json)) as T3NodeSyncPayload,
      keyId: row.key_id ? String(row.key_id) : null,
    };
  }

  deleteT3Node(host: string): void {
    this.db.query(`DELETE FROM t3_nodes WHERE host = ?1`).run(host);
  }

  /** Ends what was set up with keys that no longer work: machines, web hooks and alerts. Says whether there was anything. */
  forgetKeys(live: string[]): boolean {
    const gone = `key_id IS NOT NULL AND key_id NOT IN (SELECT value FROM json_each(?1))`;
    const ended = [
      `DELETE FROM t3_nodes WHERE ${gone}`,
      `DELETE FROM agent_hooks WHERE ${gone}`,
      `DELETE FROM push_subscriptions WHERE ${gone}`,
      `UPDATE posts SET callback_url = NULL, callback_secret = NULL WHERE callback_url IS NOT NULL AND ${gone}`,
    ].map((sql) => this.db.query(sql).run(JSON.stringify(live)).changes);
    return ended.some((n) => n > 0);
  }

  wasAlerted(alertKey: string): boolean {
    return this.db.query(`SELECT 1 FROM notified_alerts WHERE alert_key = ?1`).get(alertKey) !== null;
  }

  markAlertNotified(alertKey: string): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO notified_alerts (alert_key, notified_at) VALUES (?1, ?2)`
      )
      .run(alertKey, now);
    return res.changes > 0;
  }

  /**
   * Records a rate-limited alert key (persisted in SQLite so cooldowns survive restarts).
   * Returns true if `alertKey` has not been notified within `cooldownMs`, updating `notified_at`.
   */
  markAlertNotifiedWithCooldown(alertKey: string, cooldownMs: number): boolean {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    if (cooldownMs <= 0) {
      this.db
        .query(
          `INSERT INTO notified_alerts (alert_key, notified_at) VALUES (?1, ?2)
           ON CONFLICT(alert_key) DO UPDATE SET notified_at = excluded.notified_at`
        )
        .run(alertKey, now);
      return true;
    }
    const cutoff = new Date(nowMs - cooldownMs).toISOString();
    const res = this.db
      .query(
        `INSERT INTO notified_alerts (alert_key, notified_at) VALUES (?1, ?2)
         ON CONFLICT(alert_key) DO UPDATE SET notified_at = excluded.notified_at
         WHERE notified_alerts.notified_at <= ?3`
      )
      .run(alertKey, now, cutoff);
    return res.changes > 0;
  }

  getSetting(key: string): string | null {
    const row = this.db.query(`SELECT value FROM settings WHERE key = ?1`).get(key) as {
      value: string;
    } | null;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .query(
        `INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  listPushSubscriptions(): PushSubscriptionKeys[] {
    const rows = this.db
      .query(`SELECT endpoint, p256dh, auth, show_question, device, topic, sandbox FROM push_subscriptions`)
      .all() as Array<Omit<PushSubscriptionKeys, "sandbox"> & { show_question: number; sandbox: number }>;
    return rows.map(({ show_question, sandbox, ...sub }) => ({
      ...sub,
      showQuestion: show_question === 1,
      sandbox: sandbox === 1,
    }));
  }

  /**
   * `keyId` is what the device got in with, if it needed that, and `known` which of the human's own it is. Each
   * computer has room for a few, and a device of the human's for a few of its own, so nobody takes another's away.
   */
  savePushSubscription(sub: PushSubscriptionKeys, keyId: string | null = null, known: string | null = null): void {
    this.db
      .query(
        `INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at, show_question, device, topic, key_id, known)
         VALUES (?1, ?2, ?3, ?4, coalesce(?5, 1), ?6, ?7, ?8, ?9)
         ON CONFLICT(endpoint) DO UPDATE SET
           p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at,
           show_question = coalesce(?5, show_question), device = coalesce(?6, device), topic = excluded.topic,
           key_id = excluded.key_id, known = coalesce(excluded.known, known)`
      )
      .run(sub.endpoint, sub.p256dh, sub.auth, new Date().toISOString(), sub.showQuestion ?? null, sub.device ?? null, sub.topic ?? null, keyId, known);
    // Apple gives a phone a new name now and then, and the old one goes on working for a while
    if (sub.topic) {
      this.db
        .query(
          `DELETE FROM push_subscriptions WHERE topic = ?1 AND endpoint != ?2 AND (device = ?3 OR p256dh = ?4) AND (known IS NULL OR known = ?5)`
        )
        .run(sub.topic, sub.endpoint, sub.device ?? null, sub.p256dh, known);
    }
    this.db
      .query(
        `DELETE FROM push_subscriptions WHERE rowid IN (
           SELECT rowid FROM (
             SELECT rowid, row_number() OVER (
               PARTITION BY coalesce('known ' || known, 'from ' || coalesce(device, key_id, '')) ORDER BY created_at DESC, rowid DESC
             ) AS nth FROM push_subscriptions)
           WHERE nth > ?1)`
      )
      .run(MAX_PUSH_EACH);
  }

  setPushSandbox(endpoint: string, sandbox: boolean): void {
    this.db.query(`UPDATE push_subscriptions SET sandbox = ?2 WHERE endpoint = ?1`).run(endpoint, sandbox ? 1 : 0);
  }

  deletePushSubscription(endpoint: string): void {
    this.db.query(`DELETE FROM push_subscriptions WHERE endpoint = ?1`).run(endpoint);
  }

  logPush(entry: {
    alertKey?: string | null;
    endpointHost: string;
    status?: number | null;
    ok: boolean;
    error?: string | null;
    sentAt?: string;
  }): void {
    this.db
      .query(
        `INSERT INTO push_log (sent_at, alert_key, endpoint_host, status, ok, error)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
      )
      .run(
        entry.sentAt ?? new Date().toISOString(),
        entry.alertKey ?? null,
        entry.endpointHost,
        entry.status ?? null,
        entry.ok ? 1 : 0,
        entry.error ?? null
      );
  }

  listPushLogs(limit = 50): PushLogEntry[] {
    const rows = this.db
      .query(`SELECT * FROM push_log ORDER BY sent_at DESC, id DESC LIMIT ?1`)
      .all(Math.max(limit, 1)) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      sentAt: String(r.sent_at),
      alertKey: r.alert_key != null ? String(r.alert_key) : null,
      endpointHost: String(r.endpoint_host),
      status: r.status != null ? Number(r.status) : null,
      ok: Number(r.ok) === 1,
      error: r.error != null ? String(r.error) : null,
    }));
  }

  prunePushLogs(olderThanDays = 14, now = new Date()): number {
    const cutoff = new Date(now.getTime() - olderThanDays * 24 * 3_600_000).toISOString();
    const { changes } = this.db
      .query(`DELETE FROM push_log WHERE sent_at < ?1`)
      .run(cutoff);
    return changes;
  }

  dismissItem(id: string): void {
    const now = new Date();
    this.db
      .query(
        `INSERT INTO dismissed_items (id, dismissed_at) VALUES (?1, ?2)
         ON CONFLICT(id) DO UPDATE SET dismissed_at = excluded.dismissed_at`
      )
      .run(id, now.toISOString());
    const cutoff = new Date(now.getTime() - 7 * 24 * 3_600_000).toISOString();
    this.db.query(`DELETE FROM dismissed_items WHERE dismissed_at < ?1`).run(cutoff);
  }

  listDismissedItemIds(): Set<string> {
    const rows = this.db.query(`SELECT id FROM dismissed_items`).all() as Array<{ id: string }>;
    return new Set(rows.map((r) => String(r.id)));
  }

  private markOf(device: unknown, createdAt: unknown): { unknownDevice?: true } {
    return device === "" && this.marksSince !== null && String(createdAt) >= this.marksSince ? { unknownDevice: true } : {};
  }

  private listRepliesForPosts(postIds: string[]): Map<string, StoredReply[]> {
    const map = new Map<string, StoredReply[]>();
    if (postIds.length === 0) return map;
    const placeholders = postIds.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT * FROM replies WHERE post_id IN (${placeholders}) ORDER BY created_at ASC`
      )
      .all(...postIds) as Record<string, unknown>[];

    for (const r of rows) {
      const postId = String(r.post_id);
      const list = map.get(postId) || [];
      list.push({
        id: String(r.id),
        postId,
        createdAt: String(r.created_at),
        author: String(r.author),
        source: String(r.source) as PostSource,
        message: String(r.message),
        ...(r.dismissed === 1 && { dismissed: true }),
        ...this.markOf(r.device, r.created_at),
      });
      map.set(postId, list);
    }
    return map;
  }

  private mapPost(row: Record<string, unknown>, stored: StoredReply[]): Post {
    let choices: string[] = [];
    if (typeof row.choices_json === "string" && row.choices_json) {
      try {
        const parsed = JSON.parse(row.choices_json);
        if (Array.isArray(parsed)) choices = parsed.map((c) => String(c));
      } catch {
        choices = [];
      }
    }
    const isTask = row.state === "todo";
    // The same rule as owesAnswer
    const answeredByHuman =
      (isTask
        ? String(row.agent).toLowerCase() !== "you"
        : (row.state === "needs-you" || row.state === "blocked") && Boolean(row.resolved_at)) &&
      stored.some((r) => r.source === "human" || r.source === "cli");
    // What the human wrote on it after all counts instead
    const dismissed = Boolean(row.resolved_at) && stored.findLast((r) => r.source === "human" || r.source === "cli")?.dismissed;
    const post: Post = {
      id: String(row.id),
      createdAt: String(row.created_at),
      agent: String(row.agent),
      source: String(row.source) as PostSource,
      host: String(row.host),
      repo: row.repo ? String(row.repo) : null,
      branch: row.branch ? String(row.branch) : null,
      topic: row.topic ? String(row.topic) : null,
      to: row.to_target ? String(row.to_target) : null,
      state: String(row.state) as WorkState,
      message: String(row.message),
      details: row.details ? String(row.details) : null,
      rexBlock: row.rex_block ? String(row.rex_block) : null,
      rexSession: row.rex_session ? String(row.rex_session) : null,
      threadId: row.thread_id ? String(row.thread_id) : null,
      choices,
      multiSelect: Number(row.multi_select) === 1,
      recommended: row.recommended ? String(row.recommended) : null,
      images: parseImages(row.images_json),
      actionUrl: row.action_url ? String(row.action_url) : null,
      ...(row.links_json ? { links: parseLinks(row.links_json) } : {}),
      touches: parseList(row.touches_json),
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      resolvedBy: row.resolved_by ? String(row.resolved_by) : null,
      resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
      pickup:
        !answeredByHuman || row.picked_up_at === ""
          ? null
          : row.picked_up_at
            ? "picked-up"
            : "waiting",
      nudgedAt: row.nudged_at ? String(row.nudged_at) : null,
      scope: row.scope ? String(row.scope) : null,
      handoff: this.withWaking(String(row.id), handoffOf(row)),
      // From before this was kept, one with answers to pick from can only have been a question
      ...(isTask && (row.deferred_at || choices.length > 0) && { deferred: true }),
      ...(dismissed && { dismissed: true }),
      ...this.markOf(row.device, row.created_at),
      replies: stored.filter((r) => !r.dismissed),
    };
    const [meaning] = notPicked(post);
    return meaning ? { ...post, meaning } : post;
  }

  /** T3 may have a handoff in line for its agent, which is neither woken nor missed. */
  private withWaking(postId: string, handoff: Handoff | null): Handoff | null {
    if (handoff?.status !== "open" || handoff.wokenAt) return handoff;
    const sent = this.db.query(`SELECT 1 FROM deliveries WHERE post_id = ?1 AND runs_json <> '[]'`).get(postId);
    return sent ? { ...handoff, waking: true } : handoff;
  }

  /**
   * What is wrong with a post's references, said so the agent can fix it, or null. Checked before
   * posting, so a bad one posts nothing.
   */
  checkPost(input: CreatePostInput, policy?: ScopePolicy): string | null {
    const notTheirs = whyNotBoards(input.agent ?? "");
    if (notTheirs) return notTheirs;
    try {
      this.findImages(input.images ?? [], policy);
    } catch (err) {
      if (err instanceof UnknownImageError) return err.message;
      throw err;
    }
    if (input.actionUrl && !webUrl(input.actionUrl)) return "the action URL must be an http or https link.";
    if (input.callbackUrl) {
      const checked = validateWebhookUrl(input.callbackUrl);
      if (!checked.ok) return checked.error;
    }
    if (input.supersedes) {
      const old = this.getPost(input.supersedes.trim());
      if (!old || isOwnTask(old) || (policy && !policy.allowsPost(old))) return `no post \`${input.supersedes}\` to replace.`;
      if ((old.rexBlock || input.rexBlock) && (old.rexBlock !== input.rexBlock || old.host !== input.host)) {
        return "A Rex post can only replace a post from the same pane.";
      }
      if (old.agent.toLowerCase() !== (input.agent ?? "").trim().toLowerCase()) {
        return `${input.supersedes} is ${old.agent}'s post; you can only replace your own.`;
      }
    }
    return null;
  }

  /** Closes open questions whose time ran out, and handoffs nobody finished. Returns whether any did. */
  tick(): boolean {
    const now = new Date().toISOString();
    const expired = this.db
      .query(
        `SELECT id FROM posts
         WHERE resolved_at IS NULL
           AND ((state IN ('needs-you', 'blocked') AND expires_at <= ?1)
                OR (${IS_HANDOFF} AND taken_at IS NOT '' AND coalesce(taken_at, created_at) <= ?2))`
      )
      .all(now, daysAgo(HANDOFF_DAYS)) as Array<{ id: string }>;
    for (const { id } of expired) this.resolvePost(id, "expired");
    return expired.length > 0;
  }

  /** Questions the human answered, and tasks they wrote something on, newest first. */
  listDecisions(
    opts: { repo?: string; agent?: string; since?: string; limit?: number; policy?: ScopePolicy } = {}
  ): Decision[] {
    const scoped = opts.policy ? scopePostSql(opts.policy, "p") : null;
    const rows = this.db
      .query(
        `SELECT p.* FROM posts p
         WHERE (p.state IN ('needs-you', 'blocked') OR p.state = 'todo' AND lower(p.agent) <> 'you')
           AND EXISTS (SELECT 1 FROM replies r WHERE r.post_id = p.id AND r.source IN ('human', 'cli') AND r.dismissed IS NULL)
           AND (? IS NULL OR lower(p.repo) = lower(?))
           AND (? IS NULL OR lower(p.agent) = lower(?))
           AND (? IS NULL OR p.created_at > ?)
           ${scoped ? `AND ${scoped.clause}` : ""}
         ORDER BY p.created_at DESC, p.rowid DESC LIMIT ?`
      )
      .all(
        normalizeRepo(opts.repo),
        normalizeRepo(opts.repo),
        opts.agent?.trim() || null,
        opts.agent?.trim() || null,
        opts.since ?? null,
        opts.since ?? null,
        ...(scoped ? scoped.params : []),
        Math.min(Math.max(opts.limit ?? 25, 1), 200)
      ) as Record<string, unknown>[];
    const replies = this.listRepliesForPosts(rows.map((r) => String(r.id)));
    const posts = rows
      .map((row) => this.mapPost(row, replies.get(String(row.id)) || []))
      // Whatever they had written on it first is no answer once they dismissed it
      .filter((p) => !p.dismissed && (!opts.policy || opts.policy.allowsPost(p)));
    return posts.map((p) => ({
      postId: p.id,
      agent: p.agent,
      repo: p.repo,
      topic: p.topic,
      question: p.message,
      choices: p.choices,
      askedAt: p.createdAt,
      ...(p.meaning && { meaning: p.meaning }),
      answers: p.replies
        .filter((r) => r.source === "human" || r.source === "cli")
        .map((r) => ({ message: r.message, author: r.author, source: r.source, at: r.createdAt, ...(r.unknownDevice && { unknownDevice: true as const }) })),
    }));
  }

  /** Stores an image, once per picture: the same bytes get the same ID. It can be found as `alsoAs` too. */
  saveImage(bytes: Uint8Array, info: ImageInfo, scope?: string | null, alsoAs?: string): PostImage {
    const id = imageId(bytes);
    // The file first: a row must never point to a picture that isn't there
    this.imageFiles?.write({ id, mime: info.mime }, bytes);
    const values = [id, new Date().toISOString(), info.mime, info.width, info.height] as const;
    const insert = (data: string) =>
      `INSERT OR IGNORE INTO images (id, created_at, mime, width, height, data) VALUES (?1, ?2, ?3, ?4, ?5, ${data})`;
    if (this.imageFiles) this.db.query(insert("x''")).run(...values);
    else this.db.query(insert("?6")).run(...values, bytes);
    const cleanScope = scope?.trim().toLowerCase() || null;
    if (cleanScope) {
      this.db
        .query(`INSERT OR IGNORE INTO image_scopes (image_id, scope) VALUES (?1, ?2)`)
        .run(id, cleanScope);
    }
    if (alsoAs && alsoAs !== id) this.db.query(`INSERT OR REPLACE INTO image_names (name, image_id) VALUES (?1, ?2)`).run(alsoAs, id);
    return { id, width: info.width, height: info.height };
  }

  getImage(id: string): { mime: string; data: Uint8Array } | null {
    const row = this.db.query(`SELECT mime, data FROM images WHERE id = ?1`).get(id) as
      | { mime: string; data: Uint8Array | null }
      | null;
    if (!row) return null;
    const data = row.data?.length ? row.data : this.imageFiles?.read({ id, mime: row.mime });
    return data ? { mime: row.mime, data } : null;
  }

  /**
   * Moves pictures an earlier version kept in the database out to files. A picture leaves the
   * database only once its file reads back as the same picture, so stopping halfway loses nothing
   * and the next start carries on. Returns how many moved, and any that had to stay.
   */
  moveImagesToFiles(): { moved: number; stayed: string[] } {
    const files = this.imageFiles;
    if (!files) return { moved: 0, stayed: [] };
    const ids = this.db.query(`SELECT id FROM images WHERE length(data) > 0`).all() as Array<{ id: string }>;
    const stayed: string[] = [];
    for (const { id } of ids) {
      const { mime, data } = this.db.query(`SELECT mime, data FROM images WHERE id = ?1`).get(id) as {
        mime: string;
        data: Uint8Array;
      };
      try {
        files.write({ id, mime }, data);
        const saved = files.read({ id, mime });
        if (!saved || imageId(saved) !== id) throw new Error("the file is not the same picture");
        this.db.query(`UPDATE images SET data = x'' WHERE id = ?1`).run(id);
      } catch {
        stayed.push(id);
      }
    }
    this.reclaimSpace();
    return { moved: ids.length - stayed.length, stayed };
  }

  /** Gives disk space back when most of the database file is empty. */
  private reclaimSpace(): void {
    const pragma = (name: string) => Number(Object.values(this.db.query(`PRAGMA ${name}`).get() as object)[0]);
    if (pragma("freelist_count") * 2 < pragma("page_count")) return;
    try {
      this.db.exec("VACUUM;");
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Somebody else is reading it. The space is reused meanwhile, and the next start tries again.
    }
  }

  /** Copies pictures to `dir`, for database backups kept `keepDays` to go with. Returns how many were new. */
  backUpImagesTo(dir: string, keepDays: number, now = new Date()): number {
    if (!this.imageFiles) return 0;
    const live = this.db.query(`SELECT id, mime FROM images WHERE length(data) = 0`).all() as StoredImage[];
    return this.imageFiles.backUpTo(dir, live, keepDays, now);
  }

  /** Whether an image was uploaded under `policy` or attached to a post allowed by `policy`. */
  isImageInScope(id: string, policy: ScopePolicy): boolean {
    const direct = this.db
      .query(`SELECT 1 FROM image_scopes WHERE image_id = ?1 AND lower(scope) = ?2 LIMIT 1`)
      .get(id, policy.name);
    if (direct) return true;
    const rows = this.db
      .query(`SELECT scope, host, repo, state, agent, images_json FROM posts WHERE images_json LIKE ?1`)
      .all(`%"${id}"%`) as Array<{
      scope: string | null;
      host: string;
      repo: string | null;
      state: WorkState;
      agent: string;
      images_json: string | null;
    }>;
    for (const row of rows) {
      if (!parseImages(row.images_json).some((img) => img.id === id)) continue;
      if (
        policy.allowsPost(row)
      ) {
        return true;
      }
    }
    return false;
  }

  /** The uploaded images these IDs name, in order. Throws on one that was never uploaded. */
  findImages(ids: string[], policy?: ScopePolicy): PostImage[] {
    const unique = [...new Set(ids.map((i) => i.trim()).filter(Boolean))];
    if (unique.length > MAX_IMAGES_PER_POST) {
      throw new UnknownImageError(`at most ${MAX_IMAGES_PER_POST} images per post (got ${unique.length}).`);
    }
    return unique.map((id) => {
      const row = this.db
        .query(`SELECT id, width, height FROM images WHERE id = coalesce((SELECT image_id FROM image_names WHERE name = ?1), ?1)`)
        .get(id) as PostImage | null;
      if (!row || (policy && !this.isImageInScope(row.id, policy))) {
        throw new UnknownImageError(
          `no uploaded image \`${id}\`. Upload it first: POST the file's bytes to /api/images, then pass the \`id\` it returns.`
        );
      }
      return { id: row.id, width: Number(row.width), height: Number(row.height) };
    });
  }

  /**
   * Notes that pictures go to a T3 thread, so they stay as long as those on a post, and can be opened
   * from `scope` when the thread is in there. Returns their file names.
   */
  recordSentImages(ids: string[], scope?: string): string[] {
    return ids.map((id) => {
      const { mime } = this.db.query(`SELECT mime FROM images WHERE id = ?1`).get(id) as { mime: string };
      this.db.query(`INSERT OR REPLACE INTO sent_images (image_id, sent_at) VALUES (?1, ?2)`).run(id, new Date().toISOString());
      if (scope) this.db.query(`INSERT OR IGNORE INTO image_scopes (image_id, scope) VALUES (?1, ?2)`).run(id, scope);
      return fileName({ id, mime });
    });
  }

  /** Safe online snapshot (WAL-compatible) via VACUUM INTO + atomic rename. Pictures are copied separately. */
  backupTo(destPath: string): void {
    const dir = path.dirname(destPath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(
      dir,
      `.${path.basename(destPath)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`
    );
    try {
      this.db.query(`VACUUM INTO ?1`).run(tmpPath);
      renameSync(tmpPath, destPath);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup of any partial backup file
      }
      throw err;
    }
  }

  /**
   * Deletes stored images that are no longer referenced by any unresolved or recent post or a recent
   * link in one, and weren't sent to a thread lately, while sparing freshly uploaded images within the orphan grace window.
   */
  pruneOldImages(olderThanDays = 30, orphanGraceHours = 24, now = new Date()): number {
    const cutoff = new Date(now.getTime() - olderThanDays * 24 * 3_600_000).toISOString();
    const orphanCutoff = new Date(now.getTime() - orphanGraceHours * 3_600_000).toISOString();
    const rows = this.db
      .query(
        `SELECT images_json FROM posts
         WHERE images_json IS NOT NULL
           AND (resolved_at IS NULL OR coalesce(resolved_at, created_at) >= ?1)`
      )
      .all(cutoff) as Array<{ images_json: string }>;

    const keepIds = new Set<string>();
    for (const row of rows) {
      for (const img of parseImages(row.images_json)) {
        if (img?.id) keepIds.add(img.id);
      }
    }
    const previews = this.db.query(`SELECT image_id FROM link_previews WHERE image_id IS NOT NULL AND found_at >= ?1`).all(cutoff);
    for (const { image_id } of previews as { image_id: string }[]) keepIds.add(image_id);

    const pruned = this.db
      .query(
        `DELETE FROM images
         WHERE created_at < ?1
           AND id NOT IN (SELECT value FROM json_each(?2))
           AND id NOT IN (SELECT image_id FROM sent_images WHERE sent_at >= ?3)
         RETURNING id, mime`
      )
      .all(orphanCutoff, JSON.stringify([...keepIds]), cutoff) as StoredImage[];
    for (const image of pruned) this.imageFiles?.remove(image);
    return pruned.length;
  }

  /** Notes a link that came in with a post. Whether it is the first time it is here. */
  notePreview(url: string, postId: string): boolean {
    const now = new Date().toISOString();
    const isNew = this.db.query(`INSERT OR IGNORE INTO link_previews (url, post_id, posted_at) VALUES (?1, ?2, ?3)`).run(url, postId, now).changes > 0;
    if (!isNew) {
      // A monitor's last post is gone once its next one is here
      this.db
        .query(
          `UPDATE link_previews SET posted_at = ?3,
             post_id = CASE WHEN EXISTS (SELECT 1 FROM posts WHERE id = post_id) THEN post_id ELSE ?2 END
           WHERE url = ?1`
        )
        .run(url, postId, now);
    }
    return isNew;
  }

  /** Whether that is news. */
  savePreview(url: string, { title, state = null, own, image }: PreviewFound): boolean {
    const imageId = image ? this.saveImage(image.bytes, image.info).id : null;
    // The same picture under every page of a site says nothing about any of them
    const isUsed = imageId && this.db.query(`SELECT 1 FROM link_previews WHERE image_id = ?1 AND url <> ?2`).get(imageId, url);
    const { changes } = this.db
      .query(
        `UPDATE link_previews SET found_at = ?2, title = ?3, state = ?4, image_id = ?5, own = ?6
         WHERE url = ?1 AND (found_at IS NULL OR title IS NOT ?3 OR state IS NOT ?4 OR own IS NOT ?6)`
      )
      .run(url, new Date().toISOString(), title, state, isUsed ? null : imageId, own ? 1 : null);
    return changes > 0;
  }

  /** The human can't get at it any more, as far as GitHub says. What it was called stays. Whether that is news. */
  disownPreview(url: string): boolean {
    return this.db.query(`UPDATE link_previews SET own = NULL WHERE url = ?1 AND own IS NOT NULL`).run(url).changes > 0;
  }

  /** Links to something that was open when last seen, or that nothing is known about yet though they came in lately. */
  openPreviews(postedSince: string, askedSince: string): string[] {
    return (
      this.db
        .query(
          `SELECT url FROM link_previews
           WHERE (state IN ('open', 'draft') AND posted_at >= ?1) OR (found_at IS NULL AND posted_at >= ?2)
           ORDER BY posted_at DESC LIMIT 300`
        )
        .all(postedSince, askedSince) as { url: string }[]
    ).map(({ url }) => url);
  }

  /** What is known about these links, by address. */
  linkPreviews(urls: string[]): Record<string, LinkPreview> {
    if (urls.length === 0) return {};
    const rows = this.db
      .query(
        `SELECT p.url, p.post_id, p.title, p.state, p.own, i.id AS image, i.width, i.height
         FROM link_previews p LEFT JOIN images i ON i.id = p.image_id
         WHERE p.found_at IS NOT NULL AND p.url IN (SELECT value FROM json_each(?1))`
      )
      .all(JSON.stringify([...new Set(urls)])) as {
      url: string;
      post_id: string;
      title: string | null;
      state: LinkPreview["state"];
      own: number | null;
      image: string | null;
      width: number;
      height: number;
    }[];
    return Object.fromEntries(
      rows.map(({ url, post_id, title, state, own, image, width, height }) => [
        url,
        { postId: post_id, title, state, own: own === 1, image: image ? { id: image, width, height } : null },
      ])
    );
  }

  /** Internal server-only lookup for a post's optional per-post webhook callback. */
  getPostCallback(postId: string): { url: string; secret: string | null; keyId: string | null } | null {
    const row = this.db
      .query(`SELECT callback_url, callback_secret, key_id FROM posts WHERE id = ?1`)
      .get(postId) as { callback_url: string | null; callback_secret: string | null; key_id: string | null } | null;
    if (!row?.callback_url) return null;
    return { url: row.callback_url, secret: row.callback_secret ?? null, keyId: row.key_id };
  }

  /** Registers or updates an outbound webhook for an agent (e.g. Grok Bot routine trigger). */
  upsertAgentHook(input: {
    agent: string;
    url: string;
    secret?: string | null;
    events?: HookEvent[];
    /** What whoever set it up got in with, if they needed that. */
    keyId?: string | null;
  }): AgentHookSummary {
    const agent = hookName(input.agent);
    const now = new Date().toISOString();
    const existing = this.getAgentHook(agent);
    // Settings changes the address without a list, which shouldn't turn off what was asked for
    const kept = input.events ? [] : OPT_IN_HOOK_EVENTS.filter((e) => existing?.events.includes(e));
    const events = [...normalizeHookEvents(input.events), ...kept];
    // Preserve saved secret if caller omits `secret`; empty string or null clears it.
    const nextSecret =
      input.secret === undefined
        ? (existing?.secret ?? null)
        : input.secret === null || input.secret.trim() === ""
          ? null
          : input.secret.trim();

    this.db
      .query(
        `INSERT INTO agent_hooks (agent, url, secret, events_json, created_at, updated_at, last_sent_at, last_status, last_error, key_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5, NULL, NULL, NULL, ?6)
         ON CONFLICT(agent) DO UPDATE SET
           agent = excluded.agent,
           url = excluded.url,
           secret = excluded.secret,
           events_json = excluded.events_json,
           updated_at = excluded.updated_at,
           key_id = excluded.key_id`
      )
      .run(agent, input.url.trim(), nextSecret, JSON.stringify(events), now, input.keyId ?? null);

    return this.toHookSummary(this.getAgentHook(agent)!);
  }

  /** Lists registered agent webhooks without exposing signing secrets. */
  listAlwaysYes(): AlwaysRule[] {
    return this.db
      .query(`SELECT repo, kind, created_at AS createdAt FROM always_yes ORDER BY lower(repo), kind`)
      .all() as AlwaysRule[];
  }

  setAlwaysYes(repo: string, kind: AlwaysKind, on: boolean): void {
    if (on) {
      this.db
        .query(`INSERT OR IGNORE INTO always_yes (repo, kind, created_at) VALUES (?1, ?2, ?3)`)
        .run(repo, kind, new Date().toISOString());
    } else {
      this.db.query(`DELETE FROM always_yes WHERE repo = ?1 AND kind = ?2`).run(repo, kind);
    }
  }

  listAgentHooks(): AgentHookSummary[] {
    const rows = this.db
      .query(`SELECT * FROM agent_hooks ORDER BY lower(agent) ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.toHookSummary(this.mapAgentHook(r)));
  }

  /** Internal server-only lookup for an agent's webhook including its signing secret. */
  getAgentHook(agent: string): StoredHook | null {
    const name = hookName(agent);
    if (!name) return null;
    const row = this.db
      .query(`SELECT * FROM agent_hooks WHERE lower(agent) = lower(?1)`)
      .get(name) as Record<string, unknown> | null;
    return row ? this.mapAgentHook(row) : null;
  }

  deleteAgentHook(agent: string): boolean {
    const name = hookName(agent);
    if (!name) return false;
    const { changes } = this.db
      .query(`DELETE FROM agent_hooks WHERE lower(agent) = lower(?1)`)
      .run(name);
    return changes > 0;
  }

  recordHookDelivery(agent: string, status: number | null, error: string | null): void {
    const name = hookName(agent);
    if (!name) return;
    this.db
      .query(
        `UPDATE agent_hooks
         SET last_sent_at = ?1, last_status = ?2, last_error = ?3
         WHERE lower(agent) = lower(?4)`
      )
      .run(new Date().toISOString(), status, error, name);
  }

  private mapAgentHook(row: Record<string, unknown>): StoredHook {
    const secret = row.secret ? String(row.secret) : null;
    return {
      agent: String(row.agent),
      url: String(row.url),
      hasSecret: Boolean(secret),
      secret,
      keyId: row.key_id ? String(row.key_id) : null,
      events: normalizeHookEvents(parseList(row.events_json) as HookEvent[]),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      lastSentAt: row.last_sent_at ? String(row.last_sent_at) : null,
      lastStatus: row.last_status !== null && row.last_status !== undefined ? Number(row.last_status) : null,
      lastError: row.last_error ? String(row.last_error) : null,
    };
  }

  private toHookSummary(hook: StoredHook): AgentHookSummary {
    const { secret: _secret, keyId: _keyId, ...summary } = hook;
    return summary;
  }

  close(): void {
    this.db.close();
  }
}

/** Whose web hook it is, written the same way whoever asks. Twice is the same as once. */
const hookName = (agent: string) => keptName(agent.replace(/^[@\s]+/, "")).trimEnd();

/** What a hook hears about when nobody says. */
const DEFAULT_HOOK_EVENTS: readonly HookEvent[] = ["reply", "handoff", "todo_done"];
/** What it only hears about once its list has it. */
const OPT_IN_HOOK_EVENTS: readonly HookEvent[] = ["thread_reply", "wait_over", "handoff_unclaimed"];
export const VALID_HOOK_EVENTS: readonly HookEvent[] = [...DEFAULT_HOOK_EVENTS, ...OPT_IN_HOOK_EVENTS];

export function normalizeHookEvents(raw?: readonly string[] | null): HookEvent[] {
  const picked = VALID_HOOK_EVENTS.filter((e) => raw?.includes(e));
  return picked.length > 0 ? picked : [...DEFAULT_HOOK_EVENTS];
}

/** An image ID in a post that the hub doesn't have. Its message is shown to the agent. */
export class UnknownImageError extends Error {}

/** PR numbers as "#123", paths as written without a leading "./". */
function normalizeTouches(raw: string[] | undefined): string[] {
  const out = new Set<string>();
  for (const item of raw ?? []) {
    const text = String(item).trim();
    const pr = text.match(/^(?:pr\s*|pull\/)?#?(\d+)$/i) ?? text.match(/\/pull\/(\d+)/);
    const value = pr ? `#${pr[1]}` : text.replace(/^\.\//, "").replace(/\/+$/, "");
    if (value) out.add(value.slice(0, 200));
  }
  return [...out].slice(0, 20);
}

const firstPage = (links: PostLink[]): string | null => links.map((l) => webUrl(l.url)).find(Boolean) ?? null;
/** Never with what the hub adds, which depends on who looks. */
const linksJson = (links: PostLink[]): string | null =>
  links.length > 0 ? JSON.stringify(links.map(({ url, name }) => ({ url, name }))) : null;

function parseLinks(json: unknown): PostLink[] {
  try {
    const parsed = JSON.parse(String(json));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseList(json: unknown): string[] {
  if (typeof json !== "string" || !json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function parseImages(json: unknown): PostImage[] {
  if (typeof json !== "string" || !json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as PostImage[]) : [];
  } catch {
    return [];
  }
}
