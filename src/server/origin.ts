/**
 * Board has no login: reaching the port is the permission. Browsers break that
 * assumption, because any site you visit can make requests to your localhost
 * and tailnet. These checks keep other sites out. CLI, MCP, and relay clients
 * don't send an Origin header, so they are unaffected.
 */

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

const hostOf = (req: Request) => (req.headers.get("host") || new URL(req.url).host).toLowerCase();

/**
 * Why the board doesn't answer under this name, or null when it does. A page elsewhere can have its own
 * name lead here once it is open, and its requests are then from the same site. So only names nobody
 * else can have count: addresses, Tailscale's, the board's own and those of this computer.
 */
export async function rejectOtherName(
  req: Request,
  boardUrl: string,
  names: { has: (name: string) => Promise<boolean> }
): Promise<string | null> {
  const host = hostOf(req);
  const name = (parseUrl(`http://${host}`)?.hostname ?? "").replace(/\.$/, "");
  if (name === parseUrl(boardUrl)?.hostname.toLowerCase()) return null;
  if (name.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return null;
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".ts.net")) return null;
  if (name && (await names.has(name))) return null;
  return `Board doesn't answer under the name "${name}", since it doesn't know it as this computer's. Use http://localhost, an IP address or its Tailscale address, or start Board with --url http://${host}.`;
}

/** Returns why a request must be refused, or null when it is allowed. */
export function rejectCrossSite(req: Request, boardUrl: string): string | null {
  const board = parseUrl(boardUrl);
  const origin = req.headers.get("origin");
  if (origin !== null) {
    // "null" and malformed origins are never same-site
    const originHost = parseUrl(origin)?.host.toLowerCase();
    if (!originHost || (originHost !== hostOf(req) && originHost !== board?.host.toLowerCase())) {
      return "Cross-origin requests are not allowed.";
    }
  } else if (req.headers.get("sec-fetch-site") === "cross-site" && req.headers.get("sec-fetch-mode") !== "navigate") {
    return "Cross-site requests are not allowed.";
  }

  return null;
}
