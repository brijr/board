/** What kind of network an address belongs to. Anything not recognised counts as public. */

/** Without the wrapping, brackets or port that some programs put around it. */
export function bareIp(raw: string | null | undefined): string {
  const ip = (raw ?? "").trim().toLowerCase();
  const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(ip)?.[1];
  return (v6 ?? (/^\d+(\.\d+){3}:\d+$/.test(ip) ? ip.split(":")[0]! : ip)).replace(/^::ffff:(?=\d+\.)/, "").replace(/%.*$/, "");
}

/** The four numbers of an IPv4 address, or null when it isn't one. */
function v4(ip: string): number[] | null {
  const parts = /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip.split(".").map(Number) : [];
  return parts.length === 4 && parts.every((n) => n <= 255) ? parts : null;
}

/** An IPv6 address, as far as its first block says. */
const v6 = (ip: string) => /^[0-9a-f:]+(\d+(\.\d+){3})?$/.test(ip) && ip.includes(":");

export const isLoopback = (ip: string): boolean => ip === "::1" || v4(ip)?.[0] === 127;

/** What Tailscale gives its machines. Others use the first range too, NetBird for one. */
export function isTailnet(ip: string): boolean {
  const [a, b] = v4(ip) ?? [];
  return (a === 100 && b! >= 64 && b! <= 127) || (v6(ip) && ip.startsWith("fd7a:115c:a1e0:"));
}

/** Home and office networks, VPNs and containers. Nobody can have one of these on the internet. */
export function isPrivate(ip: string): boolean {
  const [a, b] = v4(ip) ?? [];
  if (a !== undefined) {
    return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || isTailnet(ip);
  }
  return v6(ip) && /^f([cd]|e[89ab])/.test(ip);
}
