/** Notifications for the iPhone app, sent straight to Apple with the key of whoever signed the app. */
import http2 from "node:http2";
import { appleHeaders, type AppleKey, type AppleMessage, appleSignature, SIGNATURE_MS } from "../shared/apple";

export interface AppleAnswer {
  status: number;
  /** Apple's word for what was wrong, such as BadDeviceToken. */
  reason: string | null;
}

/**
 * Apple won't take the key on this server, which says nothing about the phone. Its 403s are all about the key,
 * and several of them fit one that is only for its other server. A signature that is too old is no such sign.
 */
export const refusesKey = ({ status, reason }: AppleAnswer): boolean =>
  (status === 403 && reason !== "ExpiredProviderToken") || reason === "TopicDisallowed";

export const PRODUCTION = "https://api.push.apple.com";
export const SANDBOX = "https://api.sandbox.push.apple.com";
const WAIT_MS = 10_000;

export class ApplePush {
  private signed: { at: number; token: Promise<string> } | null = null;

  constructor(private key: AppleKey) {}

  private token(): Promise<string> {
    if (!this.signed || Date.now() - this.signed.at > SIGNATURE_MS) {
      this.signed = { at: Date.now(), token: appleSignature(this.key) };
    }
    return this.signed.token;
  }

  async send(server: string, deviceToken: string, message: AppleMessage, payload: string): Promise<AppleAnswer> {
    const answer = await this.post(server, deviceToken, message, payload);
    if (answer.reason !== "ExpiredProviderToken") return answer;
    // The Mac's clock was changed
    this.signed = null;
    return this.post(server, deviceToken, message, payload);
  }

  /** Apple only speaks HTTP/2, which `fetch` doesn't. Questions are rare enough for a connection each. */
  private async post(
    server: string,
    deviceToken: string,
    message: AppleMessage,
    payload: string
  ): Promise<AppleAnswer> {
    const authorization = `bearer ${await this.token()}`;
    const session = http2.connect(server);
    try {
      return await new Promise<AppleAnswer>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Apple didn't answer.")), WAIT_MS);
        const fail = (err: Error) => {
          clearTimeout(timer);
          reject(err);
        };
        session.on("error", fail);
        const req = session.request({
          ":method": "POST",
          ":path": `/3/device/${deviceToken}`,
          authorization,
          ...appleHeaders(message),
        });
        let status = 0;
        let body = "";
        req.setEncoding("utf8");
        req.on("response", (headers) => (status = Number(headers[":status"])));
        req.on("data", (chunk: string) => (body += chunk));
        req.on("error", fail);
        req.on("end", () => {
          clearTimeout(timer);
          let reason: string | null = null;
          try {
            reason = (JSON.parse(body) as { reason?: string }).reason ?? null;
          } catch {
            // It says nothing when all is well
          }
          if (status) resolve({ status, reason });
          else reject(new Error("Apple closed the connection."));
        });
        req.end(payload);
      });
    } finally {
      session.destroy();
    }
  }
}
