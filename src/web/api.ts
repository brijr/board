import type { AlwaysKind } from "../shared/always";
import { postTarget, type AnswerTarget, type DismissTarget, type PostTarget, type TaskTarget } from "../shared/answer";
import type { AgentHookSummary, BoardSettings, CreatePostInput, HookEvent, Post, PostLink, SeenCard, T3ActionRequest } from "../shared/types";
import { asMe, confirmBrowser, offerToConfirm, untilAllowed, whatItLacks } from "./device";
import { isStale } from "./drafts";
import { parseErrorResponse } from "./utils";

export { answerTarget, postTarget, type AnswerTarget } from "../shared/answer";

/** Board never answered, so what was sent may or may not have arrived. */
export class Unreachable extends Error {}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A computer that fell asleep can take the call and never answer. Passing something on to another one takes longer. */
const ANSWER_WAIT_MS = 12_000;
const RELAY_WAIT_MS = 40_000;

export interface Sending {
  /** Gives up on a try. One that can be given up on also has a limited time to be answered. */
  signal?: AbortSignal;
  /** How long after the tap it may still go out by itself. */
  limit?: number;
  /** It goes out once there is nothing left to undo. You are at the next question by then, so a dialog must not open for it. */
  late?: boolean;
}

/** `keepalive` lets a write that is still in flight survive the tab closing. */
export const post = (
  path: string,
  body: unknown,
  fallback: string,
  relays = false,
  { signal, late }: Sending = {},
  method = "POST"
): Promise<Response> =>
  call(
    path,
    {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      keepalive: true,
      signal,
    },
    fallback,
    relays,
    late
  );

async function call(path: string, init: RequestInit, fallback: string, relays = false, late = false, again = false): Promise<Response> {
  let res: Response;
  const send = (headers: Record<string, string> = {}) => {
    const limit = AbortSignal.timeout(relays ? RELAY_WAIT_MS : ANSWER_WAIT_MS);
    const signal = init.signal && ("any" in AbortSignal ? AbortSignal.any([init.signal, limit]) : limit);
    return asMe(path, { ...init, headers: { ...(init.headers as Record<string, string>), ...headers }, signal });
  };
  try {
    res = await send();
  } catch {
    throw new Unreachable("Could not reach Board.");
  }
  // It waits here meanwhile, and goes out once the human said on another device that this browser is theirs, or allowed it
  const lacks = init.signal?.aborted ? null : await whatItLacks(res);
  if (lacks?.missing === "device" && !again) {
    if (await confirmBrowser(late)) return call(path, init, fallback, relays, late, true);
    throw new Error("Confirm this browser first.");
  }
  if (lacks?.ask) res = await untilAllowed(lacks.ask, send, late);
  if (res.ok) return res;
  // Board says 502 when the machine it passes something on to fails, with the reason in the body.
  // From anything else it means Board itself is not there
  const json = res.headers.get("content-type")?.includes("application/json");
  if (relays && res.status === 502 && json) return res;
  if (res.status >= 502 && res.status <= 504 && !json) throw new Unreachable("Could not reach Board.");
  throw new Error(await parseErrorResponse(res, fallback));
}

/** Names one tap on Send or on an answer, so Board keeps it once however often it is sent. Starts with when that was. */
export function newSendKey(): string {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0"));
  return Date.now().toString(36).padStart(9, "0") + random.join("");
}
const madeAt = (key: string) => parseInt(key.slice(0, 9), 36);

/**
 * Sends again when the connection drops, as it does when a phone locks. That goes on for an hour,
 * also if the page slept through most of it. Later than that it only asks whether it arrived.
 * Gives back what Board said, unless all it knows is that it arrived.
 */
async function untilHeard<T>(key: string, send: () => Promise<T>, { signal, limit }: Sending = {}): Promise<T | undefined> {
  for (const pause of [1000, 3000, 0]) {
    if (isStale(madeAt(key), Date.now(), limit)) {
      await untilKnown(key, limit);
      return;
    }
    try {
      return await send();
    } catch (err) {
      if (!(err instanceof Unreachable) || signal?.aborted) throw err;
      if (pause > 0) await wait(pause);
      // It may be only the word back that got lost, so ask before saying it wasn't sent
      else if (!(await wasSent(key).catch(() => false))) throw err;
      if (signal?.aborted) throw err;
    }
  }
}

/** Whether what was sent under this key has arrived. */
export async function wasSent(key: string): Promise<boolean> {
  const signal = AbortSignal.timeout(ANSWER_WAIT_MS);
  const res = await call(`/api/sent/${key}`, { cache: "no-store", signal }, "Could not check whether it was sent");
  return ((await res.json()) as { sent: boolean }).sent;
}

/** It may have arrived without word of that getting back, and only Board can say. */
async function untilKnown(key: string, limit = 3_600_000): Promise<void> {
  for (;;) {
    try {
      if (await wasSent(key)) return;
      break;
    } catch (err) {
      if (!(err instanceof Unreachable)) throw err;
      await wait(10_000);
    }
  }
  const hours = limit / 3_600_000;
  throw new Error(`That was over ${hours === 1 ? "an hour" : `${hours} hours`} ago, so it didn’t go out by itself.`);
}

export async function deferToTodo(postId: string): Promise<void> {
  await post(`/api/posts/${encodeURIComponent(postId)}/todo`, {}, "Could not move to tasks", false, { late: true });
}

/** It is turned on from a question, along with the answer to that, and off in Settings. */
export async function setAlwaysYes(repo: string, kind: AlwaysKind, on: boolean): Promise<void> {
  await post("/api/always-yes", { repo, kind, on }, "Could not change that", false, { late: on });
}

export async function changeSettings(settings: Partial<BoardSettings>): Promise<void> {
  await post("/api/settings", settings, "Could not change that");
}

/** Where T3 asks how much Board may do on a machine. */
export async function startSignIn(host: string): Promise<string> {
  const res = await post("/api/t3/signin", { host }, "Could not reach T3 there", true);
  return ((await res.json()) as { url: string }).url;
}

/** Stops Board putting what you write into running turns on a machine, there and in its T3. */
export async function removeSignIn(host: string): Promise<void> {
  await post("/api/t3/signin/remove", { host }, "Could not remove that", true);
}

export async function dismissItem(id: string): Promise<void> {
  await post(`/api/items/${encodeURIComponent(id)}/dismiss`, {}, "Could not dismiss", false, { late: true });
}

export async function nudge(postId: string): Promise<void> {
  const path = `/api/posts/${encodeURIComponent(postId)}/nudge`;
  const res = await post(path, {}, "Could not nudge", true);
  if (!res.ok) throw new Error(await parseErrorResponse(res, "Could not deliver the answer"));
}

export async function t3Action(
  req: T3ActionRequest & { key?: string; seen?: SeenCard },
  fallback: string,
  sending?: Sending
): Promise<unknown> {
  const res = await post("/api/t3/action", req, fallback, true, sending);
  const json = (await res.json()) as { ok: boolean; output?: unknown; error?: string };
  if (!json.ok) throw new Error(json.error || fallback);
  return json.output;
}

/** Something you leave for yourself or for an agent. */
export async function writeNote(note: Pick<CreatePostInput, "host" | "repo" | "to" | "state" | "message">): Promise<void> {
  await post("/api/posts", { ...note, agent: "you", source: "human" }, "Could not post note");
}

/** Null when Board doesn't have it, or not for you. */
export async function fetchPost(postId: string, signal?: AbortSignal): Promise<Post | null> {
  const res = await fetch(`/api/posts/${encodeURIComponent(postId)}`, { cache: "no-store", signal });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(await parseErrorResponse(res, "Could not load the post"));
  return (await res.json()) as Post;
}

/** Gives back the post with the reply on it. */
async function writeOn(
  { postId, resolve, seen }: PostTarget,
  text: string,
  key?: string,
  sending?: Sending
): Promise<Post | undefined> {
  const res = await post(
    `/api/posts/${encodeURIComponent(postId)}/replies`,
    { message: text, author: "you", source: "human", resolve, key, seen },
    "Could not send reply",
    false,
    sending
  );
  // It arrived, also when the rest of the answer gets lost
  const now = await (res.json() as Promise<Post>).catch(() => undefined);
  if (now?.replies?.some((r) => r.id === `rep_${key}` && r.unknownDevice)) offerToConfirm();
  return now;
}

const dismissPost = ({ postId, seen }: DismissTarget, key?: string, sending?: Sending): Promise<Response> =>
  post(`/api/posts/${encodeURIComponent(postId)}/dismiss`, { key, seen }, "Could not dismiss", false, sending);

function changeTask(to: TaskTarget, title: string, key?: string, sending?: Sending): Promise<Response> {
  const send = (method: string, path: string, body: object = {}) =>
    post(`/api/tasks${path}`, { ...body, key }, "Could not change your tasks", false, sending, method);
  const plain = (links: PostLink[]) => links.map(({ url, name }) => ({ url, name }));
  if (to.change === "add") return send("POST", "", { title, links: to.links && plain(to.links) });
  const at = `/${encodeURIComponent(to.postId)}`;
  if (to.change === "reopen") return send("POST", `${at}/reopen`);
  if (to.change === "delete") return send("DELETE", at);
  return send("PATCH", at, { title, instructions: to.instructions, links: plain(to.links) });
}

/** Sends an answer to wherever the question came from. Board turns it down when it is no longer the question you saw. */
export async function sendAnswer(to: AnswerTarget, text: string, key?: string, sending: Sending = {}): Promise<void> {
  const send = (): Promise<unknown> => {
    if (to.kind === "post") return writeOn(to, text, key, sending);
    if (to.kind === "dismiss") return dismissPost(to, key, sending);
    if (to.kind === "task") return changeTask(to, text, key, sending);
    const answer = { host: to.host, key, seen: to.seen };
    return to.kind === "t3-question"
      ? t3Action(
          { ...answer, action: "signal", runId: to.runId, waitName: to.waitName, value: { choice: text } },
          "Failed to answer workflow",
          sending
        )
      : t3Action({ ...answer, action: "send", threadId: to.threadId, message: text }, "Failed to send message to T3", sending);
  };
  await (key ? untilHeard(key, send, sending) : send());
}

/** Writes on a post in the feed, and gives it back with that on it. `earlier` has the keys of what you wrote on it before. */
export const replyToPost = (
  on: Parameters<typeof postTarget>[0],
  message: string,
  resolve: boolean,
  key: string,
  earlier: string[]
): Promise<Post | undefined> => untilHeard(key, () => writeOn(postTarget(on, resolve, earlier), message, key));

export async function saveAgentHook(input: {
  agent: string;
  url: string;
  secret?: string | null;
  events?: HookEvent[];
}): Promise<AgentHookSummary> {
  const res = await post("/api/hooks", input, "Could not save the web hook");
  return (await res.json()) as AgentHookSummary;
}

export async function deleteAgentHook(agent: string): Promise<void> {
  await post(`/api/hooks/${encodeURIComponent(agent)}`, {}, "Could not remove the web hook", false, undefined, "DELETE");
}

export async function testAgentHook(
  agent: string
): Promise<{ ok: boolean; status: number | null; error?: string }> {
  const res = await post(`/api/hooks/${encodeURIComponent(agent)}/test`, {}, "Could not test the web hook", true);
  const json = (await res.json()) as { ok: boolean; status: number | null; error?: string };
  if (!res.ok || !json.ok) throw new Error(json.error || `Webhook returned HTTP ${json.status ?? "error"}`);
  return json;
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
