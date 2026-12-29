import dns from "node:dns/promises";
import { createHmac, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { isLinkLocal, isLoopback, isPrivate, isTailnet, isUnspecified, reaches } from "../shared/addresses";
import type { HookEvent, Post, PostSource, Reply, WorkState } from "../shared/types";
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
  };
}

export function summarizeReply(reply: Reply): NonNullable<WebhookPayload["reply"]> {
  return {
    id: reply.id,
    author: reply.author,
    source: reply.source,
    message: reply.message,
    createdAt: reply.createdAt,
  };
}

/** On this computer or a private network, where being there may be all the permission that is asked. */
const isInside = (ip: string) => isLoopback(ip) || isUnspecified(ip) || isPrivate(ip);

/** This computer or its tailnet, whichever way it is written. */
const isOurs = (ip: string) =>
  isLoopback(ip) || isUnspecified(ip) || isLinkLocal(ip) || isTailnet(ip) ||
  Object.values(networkInterfaces()).some((all) => all?.some(({ address }) => reaches(address) === ip));

const hostOf = (url: string) => new URL(url).hostname.replace(/^\[|\]$/g, "");

/** Where a URL leads, IPv4 first. Empty when nobody knows the name. */
async function addressesOf(url: string): Promise<string[]> {
  const host = hostOf(url);
  if (isIP(host)) return [reaches(host)];
  if (/(^|\.)localhost\.?$/.test(host)) return ["127.0.0.1"];
  const found = await dns.lookup(host, { all: true }).catch(() => []);
  return found.sort((a, b) => a.family - b.family).map(({ address }) => reaches(address));
}

const NOT_OURS = "From another network the board won't call its own computer or its tailnet. Use an address where your agent can be reached.";

/** Why an agent with a key can't have the board call this, as far as is known when it asks. */
export async function whyNotCall(url: string, own: string[] = []): Promise<string | null> {
  if (!URL.canParse(url)) return null;
  const known = await Promise.race([addressesOf(url), Bun.sleep(3000).then(() => [])]);
  return own.includes(hostOf(url)) || /\.ts\.net\.?$/.test(hostOf(url)) || known.some(isOurs) ? NOT_OURS : null;
}

/** `fetch`, at an address that was looked at, so the name can't lead somewhere else a moment later. */
async function fetchAt(url: string, addresses: string[], init: RequestInit): Promise<Response> {
  const host = hostOf(url);
  for (const [i, address] of addresses.entries()) {
    const at = new URL(url);
    at.hostname = address.includes(":") ? `[${address}]` : address;
    const headers = { ...(init.headers as Record<string, string>), host: new URL(url).host };
    try {
      return await fetch(at.href, { ...init, headers, ...(address !== host && { tls: { serverName: host } }) } as RequestInit);
    } catch (err) {
      // Nothing was sent yet, so the next one can be tried
      const { code } = err as { code?: string };
      if (i === addresses.length - 1 || (code !== "ConnectionRefused" && code !== "FailedToOpenSocket")) throw err;
    }
  }
  throw new Error(`Nothing is known at ${host}.`);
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
