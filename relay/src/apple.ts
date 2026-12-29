import { type AppleMessage, appleHeaders } from "../../src/shared/apple";
import type { Env } from "./env";
import type { Signature } from "./signer";

const PRODUCTION = "https://api.push.apple.com";
/** Less than a board waits for this service. */
const WAIT_MS = 8_000;

export interface Heard {
  /** What the board or the app gets as HTTP status. 410 always means: this phone is gone. */
  status: number;
  /** Apple's word for what was wrong, such as Unregistered. */
  reason: string;
}

let signature: Signature | undefined;

/** What this makes of Apple's answer. Trouble with our own key says nothing about a phone or a board. */
function read(status: number, reason: string): Heard {
  if (status === 200) return { status, reason: "" };
  if (status === 410 || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic") return { status: 410, reason };
  if (status === 403 || reason === "TopicDisallowed" || reason === "TooManyProviderTokenUpdates") return { status: 502, reason };
  if (status >= 500) return { status: 503, reason };
  return { status, reason };
}

/** Only to Apple's production server: that is where phones with a copy from TestFlight or the App Store are. */
export async function toApple(
  env: Env,
  phone: string,
  message: Omit<AppleMessage, "topic">,
  payload: string
): Promise<Heard> {
  if (!signature || signature.until <= Date.now()) signature = await env.SIGNER.getByName("apple").signature();
  let answer: Response;
  try {
    answer = await fetch(`${env.APNS_SERVER ?? PRODUCTION}/3/device/${phone}`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(WAIT_MS),
      headers: { ...appleHeaders({ ...message, topic: env.APNS_TOPIC }), authorization: `bearer ${signature.text}` },
      body: payload,
    });
  } catch {
    return { status: 504, reason: "NoAnswer" };
  }
  const said = (await answer.json().catch(() => null)) as { reason?: unknown } | null;
  return read(answer.status, typeof said?.reason === "string" ? said.reason : "");
}
