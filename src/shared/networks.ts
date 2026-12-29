/**
 * Who may be behind an address, from one home or server to a whole provider. With IPv6 each home has more
 * addresses than anybody could count, which all start the same, and one server can have thousands of homes'.
 */
export function networks(ip: string): [home: string, block: string, provider: string] {
  if (!ip.includes(":")) {
    const parts = ip.split(".");
    return [ip, parts.slice(0, 3).join("."), parts.slice(0, 2).join(".")];
  }
  const [start = "", end] = ip.split("::");
  const first = start ? start.split(":") : [];
  const last = end ? end.split(":") : [];
  const zeros = end === undefined ? [] : Array<string>(Math.max(0, 8 - first.length - last.length)).fill("0");
  const all = [...first, ...zeros, ...last];
  return [all.slice(0, 4).join(":"), all.slice(0, 3).join(":"), all.slice(0, 2).join(":")];
}
