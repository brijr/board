/**
 * Notifications for the iPhone app from TestFlight. Only Board's own key can send to that one, so they go
 * through a service that has it. Everything it does is in relay/.
 */
import { type AppleMessage, SUMMARY_TTL_SECONDS } from "../shared/apple";
import type { AppleAnswer } from "./apple";

export const RELAY = "https://push.board.systems";
const WAIT_MS = 10_000;

/** The service's address without a path, or null for one that Board can't trust with a pass. */
export function relayAddress(text: string): string | null {
  if (!URL.canParse(text)) return null;
  const { protocol, hostname, origin } = new URL(text);
  const isHere = protocol === "http:" && ["127.0.0.1", "localhost"].includes(hostname);
  return protocol === "https:" || isHere ? origin : null;
}

export interface RelayAnswer extends AppleAnswer {
  /** Whose word that is. */
  from: "apple" | "relay";
}

export class Relay {
  readonly host: string;

  constructor(readonly address: string) {
    this.host = new URL(address).host;
  }

  /** `pass` is what the phone got there for this board. Only `sealed` says anything, and only to the phone. */
  async send(pass: string, sealed: string, { quiet, name, ttl }: Omit<AppleMessage, "topic">): Promise<RelayAnswer> {
    const res = await fetch(`${this.address}/v1/send`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(WAIT_MS),
      headers: { "content-type": "application/json", authorization: `Bearer ${pass}`, "user-agent": "board" },
      body: JSON.stringify({ sealed, quiet, name, ...(ttl === SUMMARY_TTL_SECONDS && { long: true }) }),
    });
    const said = (await res.json().catch(() => null)) as { reason?: unknown; from?: unknown } | null;
    const reason = typeof said?.reason === "string" && /^\w{1,60}$/.test(said.reason) ? said.reason : null;
    // The service has a reason for turning something down. Without one, something else stands in its place
    const status = res.status >= 400 && !reason ? 502 : res.status;
    return { status, reason, from: said?.from === "apple" ? "apple" : "relay" };
  }
}
