import dns from "node:dns/promises";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { isLinkLocal, isLoopback, isPrivate, isTailnet, isUnspecified, isWithin, reaches } from "../shared/addresses";

/** What the board looks at before it calls an address that somebody else picked: a web hook, or a link in an update. */

/** On this computer or a private network, where being there may be all the permission that is asked. */
export const isInside = (ip: string) => isLoopback(ip) || isUnspecified(ip) || isPrivate(ip);

/** This computer or its tailnet, whichever way it is written. */
export const isOurs = (ip: string) =>
  isLoopback(ip) || isUnspecified(ip) || isLinkLocal(ip) || isTailnet(ip) ||
  Object.values(networkInterfaces()).some((all) => all?.some(({ address }) => reaches(address) === ip));

/** The networks this computer is in, each as an address and how much of it they share: 2001:db8::5/64. */
export const ownNetworks = (): string[] => Object.values(networkInterfaces()).flatMap((all) => all?.flatMap(({ cidr }) => cidr ?? []) ?? []);

/**
 * In one of those networks, so perhaps a router or a printer at home. With IPv6 they have addresses like any on the
 * internet, and a home gets more than one network, so there the part that is one customer's counts.
 */
export const isNearby = (ip: string, networks = ownNetworks()): boolean =>
  networks.some((network) => {
    const [address = "", shared] = network.split("/");
    return isWithin(ip, reaches(address), address.includes(":") ? Math.min(Number(shared), 48) : Number(shared));
  });

/** The name or address in a URL. A dot at the end of a name changes nothing about where it leads. */
export const hostOf = (url: string) => new URL(url).hostname.replace(/^\[|\]$|\.+$/g, "");

/** Where a URL leads, IPv4 first. Empty when nobody knows the name. */
export async function addressesOf(url: string): Promise<string[]> {
  const host = hostOf(url);
  if (isIP(host)) return [reaches(host)];
  if (/(^|\.)localhost\.?$/.test(host)) return ["127.0.0.1"];
  const found = await dns.lookup(host, { all: true }).catch(() => []);
  return found.sort((a, b) => a.family - b.family).map(({ address }) => reaches(address));
}

/** `fetch`, at an address that was looked at, so the name can't lead somewhere else a moment later. */
export async function fetchAt(url: string, addresses: string[], init: RequestInit): Promise<Response> {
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
