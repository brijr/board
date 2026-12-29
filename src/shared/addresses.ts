/** What kind of network an address belongs to. Anything not recognised counts as public. */

/** Without the wrapping, brackets or port that some programs put around it. */
export function bareIp(raw: string | null | undefined): string {
  const said = (raw ?? "").trim().toLowerCase();
  const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(said)?.[1];
  const ip = (v6 ?? (/^\d+(\.\d+){3}:\d+$/.test(said) ? said.split(":")[0]! : said)).replace(/%.*$/, "");
  // An IPv4 address as IPv6, ::ffff:127.0.0.1 or ::ffff:7f00:1
  return within(ip, [0, 0, 0, 0, 0, 0xffff]) ?? ip;
}

/** The four numbers of an IPv4 address, or null when it isn't one. */
function v4(ip: string): number[] | null {
  const parts = /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip.split(".").map(Number) : [];
  return parts.length === 4 && parts.every((n) => n <= 255) ? parts : null;
}

/** The eight blocks of an IPv6 address, or null when it isn't one. */
export function v6(ip: string): number[] | null {
  if (!ip.includes(":")) return null;
  // The last two can be written the IPv4 way
  const last = ip.lastIndexOf(":") + 1;
  const four = v4(ip.slice(last));
  const all = four ? `${ip.slice(0, last)}${((four[0]! << 8) | four[1]!).toString(16)}:${((four[2]! << 8) | four[3]!).toString(16)}` : ip;
  const [start, end, more] = all.split("::").map((half) => (half ? half.split(":") : []));
  if (!start || more) return null;
  const blocks = end ? [...start, ...Array<string>(Math.max(0, 8 - start.length - end.length)).fill("0"), ...end] : start;
  return blocks.length === 8 && blocks.every((b) => /^[0-9a-f]{1,4}$/.test(b)) ? blocks.map((b) => parseInt(b, 16)) : null;
}

/** The IPv4 address in the end of an IPv6 one that starts with these blocks. */
function within(ip: string, start: number[]): string | null {
  const blocks = v6(ip);
  if (!blocks || !start.every((b, i) => blocks[i] === b)) return null;
  return blocks.slice(6).flatMap((b) => [b >> 8, b & 255]).join(".");
}

/** What an address reaches in the end. Some IPv6 ones only pass on to an IPv4 one. */
export function reaches(raw: string): string {
  const ip = bareIp(raw);
  if (ip === "::" || ip === "::1") return ip;
  return within(ip, [0, 0, 0, 0, 0, 0]) ?? within(ip, [0x64, 0xff9b, 0, 0, 0, 0]) ?? ip;
}

export const isLoopback = (ip: string): boolean => ip === "::1" || v4(ip)?.[0] === 127;
/** Reaches the computer that asks. */
export const isUnspecified = (ip: string): boolean => ip === "::" || v4(ip)?.[0] === 0;
/** Only on the same wire, and where clouds keep a computer's own keys. */
export function isLinkLocal(ip: string): boolean {
  const [a, b] = v4(ip) ?? [];
  return (a === 169 && b === 254) || (((v6(ip)?.[0] ?? 0) & 0xffc0) === 0xfe80);
}

/** What Tailscale gives its machines. Others use the first range too, NetBird for one. */
export function isTailnet(ip: string): boolean {
  const [a, b] = v4(ip) ?? [];
  const [first, second, third] = v6(ip) ?? [];
  return (a === 100 && b! >= 64 && b! <= 127) || (first === 0xfd7a && second === 0x115c && third === 0xa1e0);
}

/** Home and office networks, VPNs and containers. Nobody can have one of these on the internet. */
export function isPrivate(ip: string): boolean {
  const [a, b] = v4(ip) ?? [];
  if (a !== undefined) {
    return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || isLinkLocal(ip) || isTailnet(ip);
  }
  return ((v6(ip)?.[0] ?? 0) & 0xfe00) === 0xfc00 || isLinkLocal(ip);
}

/** Ranges that are in no home and yet lead nowhere on the internet, or on to somewhere else. */
const RESERVED_V4: [from: number[], bits: number][] = [
  [[192, 0, 0, 0], 24],
  [[192, 0, 2, 0], 24],
  [[192, 88, 99, 0], 24],
  [[198, 18, 0, 0], 15],
  [[198, 51, 100, 0], 24],
  [[203, 0, 113, 0], 24],
  [[224, 0, 0, 0], 3],
];
const asNumber = (parts: number[]) => parts.reduce((n, part) => n * 256 + part, 0);

/** Whether two addresses of the same kind start with the same so many bits. */
export function isWithin(ip: string, other: string, bits: number): boolean {
  const inBits = (a: string) => (v6(a)?.map((b) => b.toString(2).padStart(16, "0")) ?? v4(a)?.map((n) => n.toString(2).padStart(8, "0")))?.join("");
  const [one, two] = [inBits(ip), inBits(other)];
  return one !== undefined && one.length === two?.length && one.slice(0, bits) === two.slice(0, bits);
}

/** Certain to be somewhere on the internet. The other checks let through what they don't recognise, and this one doesn't. */
export function isPublic(ip: string): boolean {
  if (isLoopback(ip) || isUnspecified(ip) || isPrivate(ip)) return false;
  const four = v4(ip);
  if (four) return !RESERVED_V4.some(([from, bits]) => Math.floor(asNumber(four) / 2 ** (32 - bits)) === asNumber(from) / 2 ** (32 - bits));
  const [first = 0, second = 0] = v6(ip) ?? [];
  // All there is today starts with 2 or 3. In there, some pass on to IPv4 and some are only for examples
  return (first & 0xe000) === 0x2000 && !(first === 0x2001 && (second < 0x200 || second === 0xdb8)) && first !== 0x2002 && first !== 0x3fff;
}

/** Endings that names have only at home, at work or in examples. */
const NOT_ON_THE_INTERNET = /\.(?:local|localhost|localdomain|lan|home|internal|intranet|corp|private|arpa|test|example|invalid|onion|ts\.net)$/;

/** Whether a name in an address can be one on the internet, by the look of it. */
export function isPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host.includes(":") || v4(host)) return isPublic(reaches(host));
  return host.includes(".") && !NOT_ON_THE_INTERNET.test(host);
}
