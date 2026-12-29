/** Puts the made-up agents on a board, and stands in for the T3 they would run in. */
import type { BoardHub } from "../src/server/hub";
import type { Post, T3ActionRequest, T3Project, T3SignInStatus, T3Thread, T3WorkflowQuestion } from "../src/shared/types";
import type { DemoPost, DemoThread, Found, Shot } from "./posts";

const T3_URL = "https://example.com";
/** The machine the board and all of its agents are on. */
export const HOST = "studio";

/** A time as the board writes it, some minutes before now. */
export const minutesAgo = (minutes: number, now = Date.now()) => new Date(now - minutes * 60_000).toISOString();

/** Some have an icon picked in T3 and some a logo in their folder. One without either gets a letter. */
export const projectsIn = (folder: string): T3Project[] =>
  ["api", "docs", "mobile", "storefront"].map((id) => ({
    id,
    title: id,
    workspaceRoot: `${folder}/${id}`,
    icon: id === "api" ? { name: "server", color: "sky" } : id === "storefront" ? { name: "shopping-bag", color: "orange" } : null,
  }));

/** Notes what is made up to be behind a post's link, so nobody opens it. */
export function saveFound(hub: BoardHub, { id, actionUrl }: Pick<Post, "id" | "actionUrl">, found: Found, picture: FillOptions["picture"]): void {
  hub.db.notePreview(actionUrl!, id);
  hub.db.savePreview(actionUrl!, found);
  if (found.shot) hub.db.db.query("UPDATE link_previews SET image_id = ?1 WHERE url = ?2").run(picture(found.shot), actionUrl!);
}

interface FillOptions {
  /** Puts a picture on the board and says what it is called there. */
  picture: (shot: Shot) => string;
  now?: number;
  /** What a post is called, for a board that has to come out the same every time. */
  name?: (post: DemoPost) => string;
}

/** Returns how many minutes ago each agent that is still at work checked in, by its post. */
export function fill(hub: BoardHub, posts: DemoPost[], { picture, now, name }: FillOptions): Map<string, number> {
  const sql = hub.db.db;
  const ago = (minutes: number) => minutesAgo(minutes, now);
  const activeAges = new Map<string, number>();

  for (const demoPost of posts.toSorted((a, b) => b.age - a.age)) {
    const { age, done, replies, answered, pickedUp, retryIn, taken, finished, shots, found, ...post } = demoPost;
    const named = name?.(demoPost);
    const images = (shots ?? []).map(picture);
    // Straight into the database: a handoff here must not look for a real agent to wake
    const links = post.links?.map((link) => {
      const words = /^post:(.+)/.exec(link.url)?.[1];
      return words ? { ...link, url: `post:${hub.db.listPosts({ limit: 500 }).find((p) => p.message.includes(words))!.id}` } : link;
    });
    const made = hub.db.createPost(
      { id: named && `post_${named}`, host: HOST, ...post, links, images, source: post.agent === "you" ? "human" : "mcp" },
      HOST
    );
    const { id } = made;
    if (found) saveFound(hub, made, found, picture);
    for (const [i, r] of (replies ?? []).entries()) {
      hub.createReply({
        postId: id,
        id: named && `rep_${named}${i}`,
        author: r.author,
        message: r.message,
        source: r.human ? "human" : "mcp",
        resolve: r.human && post.state !== "todo",
      });
      // Some time between the post and now, and long since read
      sql.query("UPDATE replies SET created_at = ?1, had_at = ?1 WHERE post_id = ?2 AND message = ?3").run(ago(answered ?? age / 2 ** (i + 1)), id, r.message);
      sql.query("UPDATE posts SET picked_up_at = ?1 WHERE id = ?2").run(ago(0), id);
    }
    if (answered !== undefined) {
      sql
        .query("UPDATE posts SET resolved_at = ?1, picked_up_at = ?2 WHERE id = ?3")
        .run(ago(answered), pickedUp ? ago(answered - 1) : null, id);
      // It is a thread that stopped, or an agent that went elsewhere
      sql.query("DELETE FROM presence WHERE post_id = ?1").run(id);
    } else if (post.state !== "done" && age < 45) activeAges.set(id, age);
    if (retryIn !== undefined) {
      sql.query("UPDATE replies SET had_at = NULL WHERE post_id = ?1").run(id);
      hub.db.saveDelivery({
        postId: id, host: HOST, threadId: post.threadId!, message: null, byHuman: true, fails: 3, runs: [],
        nextAt: retryIn === null ? null : Date.now() + retryIn * 60_000,
        gaveUpAt: retryIn === null ? ago(0) : null,
      });
    }
    if (done !== undefined) sql.query("UPDATE posts SET resolved_at = ?1, resolved_by = 'you' WHERE id = ?2").run(ago(done), id);
    if (post.to) sql.query("UPDATE posts SET woken_at = ?1 WHERE id = ?2").run(ago(age), id);
    if (taken !== undefined) sql.query("UPDATE posts SET taken_at = ?1, taken_by = to_target WHERE id = ?2").run(ago(taken), id);
    if (finished !== undefined) {
      sql.query("UPDATE posts SET resolved_at = ?1, resolved_by = to_target WHERE id = ?2").run(ago(finished), id);
    }
    sql.query("UPDATE posts SET created_at = ?1 WHERE id = ?2").run(ago(age), id);
    sql.query("UPDATE presence SET updated_at = ?1 WHERE post_id = ?2").run(ago(age), id);
  }
  return activeAges;
}

/** What a T3 thread is about to say, or was told. */
interface Message {
  role: "user" | "assistant";
  text: string;
}

export interface T3Now {
  threads: T3Thread[];
  questions: T3WorkflowQuestion[];
  /** Per thread, from the first time somebody looks. */
  messages: Record<string, Message[]>;
}

/** Stands in for T3: actions change the demo, and reach nothing real. */
export class PretendT3 {
  constructor(
    private hub: BoardHub,
    /** All there is to know, so a board that is put away can be taken out again. */
    readonly now: T3Now,
    private others: {
      /** Whether Board may tell a busy agent something right away. Nobody asks when this isn't there. */
      signIn?: T3SignInStatus;
      machines?: Array<[string, T3SignInStatus]>;
      projects?: T3Project[];
      /** After something was sent to a thread, or one was started. */
      onSent?: (thread: T3Thread, text: string) => void;
      onStarted?: (thread: T3Thread) => void;
    } = {}
  ) {
    hub.runT3Action = async (req) => {
      // A real one never answers within the same call, and the hub counts on that
      await Promise.resolve();
      return this.act(req);
    };
  }

  static begin(threads: DemoThread[], questions: T3WorkflowQuestion[] = [], now?: number): T3Now {
    return {
      threads: threads.map(({ age, ...t }, i) => ({
        id: `t${i}`,
        host: HOST,
        t3Url: T3_URL,
        projectId: t.projectTitle ?? "api",
        projectTitle: "api",
        provider: "claude",
        branch: "main",
        worktreePath: null,
        isSubagent: false,
        parentThreadId: null,
        runStatus: "running",
        latestMessage: null,
        updatedAt: minutesAgo(age, now),
        pullRequests: [],
        pendingRequests: [],
        ...t,
      })),
      questions,
      messages: {},
    };
  }

  /** Tells the board how it is, as a real one does every few seconds. */
  sync(): void {
    const { threads, questions } = this.now;
    this.hub.syncT3Node({
      host: HOST,
      t3Url: T3_URL,
      relayUrl: null,
      projects: this.others.projects ?? projectsIn("/code"),
      threads,
      workflowQuestions: questions,
      signIn: this.others.signIn,
    });
    for (const [host, signIn] of this.others.machines ?? []) {
      this.hub.syncT3Node({ host, t3Url: T3_URL, relayUrl: null, projects: [], threads: [], workflowQuestions: [], signIn });
    }
  }

  /** What a thread says or does next. */
  goesOn(id: string, change: Partial<T3Thread>): void {
    this.now.threads = this.now.threads.map((t) => (t.id === id ? { ...t, ...change, updatedAt: minutesAgo(0) } : t));
    if (change.latestMessage && this.now.messages[id]) this.now.messages[id].push({ role: "assistant", text: change.latestMessage });
    this.sync();
  }

  private act(req: T3ActionRequest): { ok: boolean; output?: unknown } {
    const id = req.threadId ?? "";
    const { now, others } = this;
    const thread = now.threads.find((t) => t.id === id);
    const log = (now.messages[id] ??= [
      { role: "user", text: thread?.title ?? "Start" },
      { role: "assistant", text: thread?.latestMessage ?? "Running `bun test`, **41 of 63** passing." },
    ]);
    if (req.action === "show") return { ok: true, output: { messages: log } };
    if (req.action === "send") {
      log.push({ role: "user", text: req.message ?? "" });
      if (thread) others.onSent?.(thread, req.message ?? "");
    }
    if (req.action === "signal") now.questions = now.questions.filter((q) => q.runId !== req.runId);
    if (req.action === "start") {
      const project = req.project ?? "api";
      const started: T3Thread = {
        ...now.threads[0]!,
        id: crypto.randomUUID(),
        title: req.title || req.message || "New thread",
        projectId: project,
        projectTitle: project,
        subagentCount: 0,
        pullRequests: [],
        pendingRequests: [],
        runStatus: "running",
        latestMessage: "Starting…",
        updatedAt: minutesAgo(0),
      };
      now.threads = [started, ...now.threads];
      others.onStarted?.(started);
    }
    this.sync();
    return { ok: true };
  }
}
