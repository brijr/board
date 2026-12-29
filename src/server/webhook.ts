import { createHmac, randomUUID } from "node:crypto";
import type { HookEvent, Post, PostSource, Reply, WorkState } from "../shared/types";
import { addressesOf, fetchAt, hostOf, isInside, isOurs } from "./outside";
import type { Outcome } from "./waits";

export type WebhookEventType = HookEvent | "test";

export interface WebhookPayload {
  event: WebhookEventType;
  boardUrl: string;
  agent: string;
  text: string;
  post?: {
    id: string;
    state: WorkState;
    agent: string;
    host: string;
    repo: string | null;
    branch: string | null;
    topic: string | null;
    to: string | null;
    message: string;
    details: string | null;
    createdAt: string;
    resolvedAt: string | null;
    /** What the human's pick from several says about the choices they left out. `text` says it too. */
    meaning?: string;
  };
  reply?: {
    id: string;
    author: string;
    source: PostSource;
    message: string;
    createdAt: string;
    /** An agent wrote it as it closed the thread. Only with `thread_reply`. */
    closing?: true;
  };
  /** The human closed the question without answering it, so there is no `reply`. */
  dismissed?: true;
  replies?: Array<{
    id: string;
    author: string;
    source: PostSource;
    message: string;
    createdAt: string;
    closing?: true;
  }>;
  /** Everything the agent was waiting for that this is about. Only with `wait_over`. */
  ended?: Array<{ postId: string; outcome: Outcome }>;
  /** The handoffs that nobody picked up. Only with `handoff_unclaimed`. */
  unclaimed?: Array<{ postId: string }>;
}

export interface WebhookSendResult {
  ok: boolean;
  status: number | null;
  error?: string;
}

const TAILNET_V4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/;
const LINK_LOCAL_V4 = /^169\.254\./;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isTailnetOrLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(h)) return true;
  if (h.endsWith(".ts.net")) return true;
  if (TAILNET_V4.test(h)) return true;
  return false;
}

/**
 * Validates an outbound webhook URL:
 * - Allows `https://` to any non-link-local host (e.g. Grok Bot webhook triggers, tailnet HTTPS).
 * - Allows `http://` only to loopback or Tailscale tailnet hosts (`100.64.0.0/10`, `*.ts.net`).
 * - Rejects link-local metadata endpoints (`169.254.*`, `fe80:*`).
 */
export function validateWebhookUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "Webhook URL is required." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Webhook URL must be a valid http(s) URL." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "Webhook URL must start with https:// or http://." };
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) return { ok: false, error: "Webhook URL is missing a hostname." };
  if (LINK_LOCAL_V4.test(host) || host.startsWith("fe80:") || host.startsWith("[fe80:")) {
    return { ok: false, error: "Link-local webhook addresses are not allowed." };
  }
  if (parsed.protocol === "http:" && !isTailnetOrLoopback(host)) {
    return {
      ok: false,
      error: "Plaintext http:// webhooks are only allowed for Tailscale (*.ts.net, 100.64.0.0/10) or localhost.",
    };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Standard Webhooks HMAC-SHA256 signing (used natively by Grok Bot webhook triggers).
 * Signed content: `${webhookId}.${timestamp}.${rawBody}`.
 * Secrets prefixed with `whsec_` are base64-decoded after stripping the prefix;
 * raw secrets without the prefix are used directly as UTF-8 bytes.
 */
export function signStandardWebhook(
  secret: string,
  rawBody: string,
  opts: { id?: string; timestamp?: number } = {}
): {
  "webhook-id": string;
  "webhook-timestamp": string;
  "webhook-signature": string;
} {
  const webhookId = opts.id ?? `msg_${randomUUID().replace(/-/g, "")}`;
  const timestamp = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const trimmed = secret.trim();
  const key = trimmed.startsWith("whsec_")
    ? Buffer.from(trimmed.slice("whsec_".length), "base64")
    : Buffer.from(trimmed, "utf8");
  const signedContent = `${webhookId}.${timestamp}.${rawBody}`;
  const sig = createHmac("sha256", key).update(signedContent, "utf8").digest("base64");
  return {
    "webhook-id": webhookId,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${sig}`,
  };
}

export function summarizePost(post: Post): NonNullable<WebhookPayload["post"]> {
  return {
    id: post.id,
    state: post.state,
    agent: post.agent,
    host: post.host,
    repo: post.repo,
    branch: post.branch,
    topic: post.topic,
    to: post.to,
    message: post.message,
    details: post.details,
    createdAt: post.createdAt,
    resolvedAt: post.resolvedAt,
    ...(post.meaning && { meaning: post.meaning }),
  };
}

export function summarizeReply(reply: Reply): NonNullable<WebhookPayload["reply"]> {
  return {
    id: reply.id,
    author: reply.author,
    source: reply.source,
    message: reply.message,
    createdAt: reply.createdAt,
    ...(reply.unknownDevice && { unknownDevice: true as const }),
  };
}

const NOT_OURS = "From another network the board won't call its own computer or its tailnet. Use an address where your agent can be reached.";

/** Why an agent with a key can't have the board call this, as far as is known when it asks. */
export async function whyNotCall(url: string, own: string[] = []): Promise<string | null> {
  if (!URL.canParse(url)) return null;
  const known = await Promise.race([addressesOf(url), Bun.sleep(3000).then(() => [])]);
  return own.includes(hostOf(url)) || /\.ts\.net\.?$/.test(hostOf(url)) || known.some(isOurs) ? NOT_OURS : null;
}

/**
 * Sends it, and follows where it is sent on to. Nobody outside can send it to something inside. What an
 * agent with a key set up doesn't reach this computer or the tailnet at all, where a request from the
 * board counts for more than one from that agent.
 */
async function follow(url: string, init: RequestInit, forAgent: boolean, boardUrl: string): Promise<Response> {
  const first = await addressesOf(url);
  for (let to = url, at = first, hops = 0; ; hops++) {
    if (forAgent) {
      const checked = validateWebhookUrl(to);
      if (!checked.ok) throw new Error(checked.error);
      if (at.some(isOurs) || hostOf(to) === hostOf(boardUrl)) throw new Error(NOT_OURS);
    }
    const res = forAgent || hops > 0 ? await fetchAt(to, at, { ...init, redirect: "manual" }) : await fetch(to, { ...init, redirect: "manual" });
    const next = res.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(res.status) || !next) return res;
    to = new URL(next, to).href;
    at = await addressesOf(to);
    if (hops === 5 || (at.some(isInside) && !first.some(isInside))) {
      throw new Error(`It was redirected to ${new URL(to).origin}, where the board doesn't follow.`);
    }
    if (res.status < 307) init = { ...init, method: "GET", body: undefined };
  }
}

export async function sendWebhook(opts: {
  url: string;
  secret?: string | null;
  payload: WebhookPayload;
  timeoutMs?: number;
  /** An agent with a key set it up, from a network where being there isn't enough. */
  forAgent?: boolean;
}): Promise<WebhookSendResult> {
  const checked = validateWebhookUrl(opts.url);
  if (!checked.ok) return { ok: false, status: null, error: checked.error };

  const rawBody = JSON.stringify(opts.payload);
  const webhookId = `msg_${randomUUID().replace(/-/g, "")}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    // With the app's first name, for receivers that look for it
    "user-agent": "board/0.1 bodo/0.1",
    "webhook-id": webhookId,
    "webhook-timestamp": String(timestamp),
  };
  if (opts.secret?.trim()) {
    Object.assign(headers, signStandardWebhook(opts.secret, rawBody, { id: webhookId, timestamp }));
  }

  try {
    const init = { method: "POST", headers, body: rawBody, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) };
    const res = await follow(checked.url, init, opts.forAgent === true, opts.payload.boardUrl);
    if (res.ok) return { ok: true, status: res.status };
    const text = (await res.text().catch(() => "")).trim().slice(0, 200);
    return {
      ok: false,
      status: res.status,
      error: text ? `HTTP ${res.status}: ${text}` : `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
