import path from "node:path";
import { ACCESS_FILE } from "../server";
import { Access, CODE_MINUTES } from "../server/access";
import { defaultDbPath } from "../server/db";
import { PeerLookup } from "../server/peers";
import { privateAddresses, readCertificate, whereToListen, type NetworkOptions } from "../server/network";
import { type AccessState, inviteLink } from "../shared/access";
import { CHECKS, type Check, type Counted, deviceLabel, type KnownDevice } from "../shared/devices";
import { COUNTED_DAYS } from "../server/watch";
import { easiest, joinLine, keyLines, plainest } from "../shared/key-lines";
import { getTailscaleInfo } from "../shared/tailscale";
import { configToChange, loadConfig, saveConfig } from "./config";
import { isServiceRunning, restartLaunchdService } from "./service";
import { ansi, timeAgoShort } from "./ui";

const DOOR = "The computer's own firewall has to let Board in. macOS asks about that once.";

const when = (iso: string) => {
  const t = timeAgoShort(iso);
  return t === "now" || t === "0m" ? "just now" : `${t} ago`;
};

const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};

/** What Board does about answers that aren't from a device of the human's. */
const CHECK_WORDS: Record<Check, string> = {
  count: "Answers count wherever they come from. Board only counts the ones that aren't from your devices.",
  watch: "Answers count wherever they come from. The ones that aren't from your devices say so.",
  on: "Only your devices can answer for you. Anything else is turned away.",
};

const ACT_WORDS: Record<Counted["act"], string> = {
  answer: "answers", dismiss: "dismissed questions", task: "changes to tasks", post: "posts", later: "questions put off",
  card: "hidden cards", nudge: "answers sent again", workflow: "answers to workflows", message: "messages to T3",
};

/** "3 answers, 1 post" for each sender. */
function printCounted(title: string, counted: Counted[]): void {
  console.log(`  ${ansi.bold(title)}: ${counted.length === 0 ? "nothing" : ""}`);
  for (const sender of new Set(counted.map((c) => c.sender))) {
    const all = counted.filter((c) => c.sender === sender).map((c) => `${c.n} ${ACT_WORDS[c.act]}`);
    console.log(`    ${sender.padEnd(24)} ${ansi.dim(all.join(", "))}`);
  }
}

/** Where the board on this computer is open on other networks. Null when it isn't running. */
async function openAt(port: number): Promise<string[] | null> {
  const { ipv4 } = await getTailscaleInfo();
  for (const ip of ["127.0.0.1", ...(ipv4 ? [ipv4] : [])]) {
    try {
      const res = await fetch(`http://${ip}:${port}/api/access`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return ((await res.json()) as AccessState).addresses;
    } catch {
      // Not there
    }
  }
  return null;
}

export async function runNetwork(sub: string | undefined, opts: { address?: string; cert?: string; certKey?: string; port: number }): Promise<void> {
  const config = sub ? configToChange() : loadConfig();
  if (sub === "on") {
    const [cert, certKey] = [opts.cert, opts.certKey].map((file) => file && path.resolve(file));
    const network: NetworkOptions = { address: opts.address, cert, certKey };
    const certificate = readCertificate(network);
    if (typeof certificate === "string") stop(certificate);
    const { refused } = whereToListen({ network, usual: "127.0.0.1", tailscaleIps: [], own: [] });
    if (refused) stop(refused);
    saveConfig({ ...config, network });
  } else if (sub === "off") {
    saveConfig({ ...config, network: undefined });
  } else if (sub) {
    stop("Usage: board network [on [ip] [--cert <file> --cert-key <file>] | off]");
  }

  const wanted = Boolean(loadConfig().network);
  let addresses = await openAt(opts.port);
  if (sub && (await isServiceRunning()).running) {
    const { ok, error } = await restartLaunchdService();
    if (!ok) stop(`Saved, but Board could not be started again: ${error}`);
    // It takes a moment to come back, and the old one can still answer
    for (let tries = 0; tries < 40; tries++) {
      await Bun.sleep(250);
      addresses = await openAt(opts.port);
      if (addresses && addresses.length > 0 === wanted) break;
    }
  }

  const isOpen = Boolean(addresses?.length);
  if (!wanted && !isOpen) {
    console.log("Board is closed to other networks. Only this computer and your tailnet reach it.");
    if (!sub) console.log(ansi.dim("Open it with `board network on`. Then everyone from there needs a key."));
    return;
  }
  const certificate = wanted && !isOpen && readCertificate(loadConfig().network!);
  if (typeof certificate === "string") stop(`Board isn't open to other networks: ${certificate}`);
  if (wanted !== isOpen) {
    console.log(`Saved. Board will be ${wanted ? "open" : "closed"} to other networks once you ${addresses ? "stop it and start it again" : "start it"} with \`board up\`.`);
    if (wanted && !addresses) for (const ip of await privateAddresses()) console.log(`  http://${ip}:${opts.port}`);
    return;
  }
  console.log("Board is open to other networks. Everyone from there needs a key.");
  for (const address of addresses!) console.log(`  ${ansi.cyan(address)}`);
  console.log("");
  console.log(`  ${ansi.bold("board access add <name>")}   let an agent in`);
  console.log(`  ${ansi.bold("board access invite")}       let yourself in, on a phone or another computer`);
  console.log(ansi.dim(`\n  ${DOOR}`));
}

export async function runAccess(
  sub: string | undefined,
  what: string,
  opts: { dbPath?: string; port: number; url?: string }
): Promise<void> {
  const access = new Access(path.join(path.dirname(opts.dbPath ?? defaultDbPath()), ACCESS_FILE));
  const tty = process.stdout.isTTY;

  /** What to print: the address they gave, or the ones it is open on. */
  const addresses = async (): Promise<string[]> => {
    if (opts.url) return [opts.url.replace(/\/$/, "")];
    const open = await openAt(opts.port);
    if (open?.length) return open;
    if (!loadConfig().network) return stop("Board is closed to other networks, so nobody needs a key yet. Open it with `board network on`.");
    const { cert } = loadConfig().network!;
    if (open === null && !cert) return (await privateAddresses()).map((ip) => `http://${ip}:${opts.port}`);
    return stop("Board isn't open to other networks right now. See `board network`.");
  };

  /** Phones on your Tailscale account that would count, but haven't opened Board yet. */
  const newPhones = async () => {
    const known = new Set(access.devices.phones().map((d) => d.node));
    return ((await new PeerLookup().phones()) ?? []).filter(({ node }) => !known.has(node) && !access.devices.isOff(node));
  };

  switch (sub) {
    case undefined:
    case "list": {
      const entries = access.list();
      if (entries.length === 0) console.log("Nobody has a key. This computer and your tailnet don't need one.");
      const wide = Math.max(...entries.map((e) => e.name.length));
      for (const e of entries) {
        const used = e.usedAt ? `used ${when(e.usedAt)} from ${e.usedFrom}` : `made ${when(e.createdAt)}, not used yet`;
        console.log(`  ${ansi.bold(e.name.padEnd(wide))}  ${e.kind.padEnd(7)}  ${ansi.dim(`${e.id}  ${used}`)}`);
      }
      const devices = access.devices.list();
      const phones = await newPhones();
      if (devices.length + phones.length > 0) console.log("\nYour devices:");
      for (const d of devices) {
        const used = d.usedAt ? `used ${when(d.usedAt)}` : `since ${when(d.createdAt)}`;
        console.log(`  ${ansi.bold(deviceLabel(d))}  ${ansi.dim(`${d.id}  ${d.off ? "removed" : used}`)}`);
      }
      for (const { name } of phones) console.log(`  ${ansi.bold(name)}  ${ansi.dim("counts once it opens Board")}`);
      break;
    }

    case "add": {
      if (!what) stop("Usage: board access add <name>");
      const url = plainest(await addresses());
      const lines = keyLines(url, access.add("agent", what).key);
      // For `board access add ci | pbcopy`
      if (!tty) {
        console.log(lines.any);
        break;
      }
      console.log(`\nGive ${ansi.bold(what)} this line. Its key is in there, and is shown only now.\n`);
      console.log(ansi.cyan(lines.any));
      console.log(`\n${ansi.dim("Or connect it as an MCP server.")}\n`);
      console.log(`${ansi.bold("Claude Code")}\n${lines.claude}\n`);
      console.log(`${ansi.bold("Codex")}\n${lines.codex}\n`);
      console.log(`${ansi.bold("Cursor and others")}\n${lines.json}\n`);
      break;
    }

    case "add-machine": {
      if (!what) stop("Usage: board access add-machine <name>");
      const why = access.whyNotMachine(what);
      if (why) stop(why);
      const line = joinLine(plainest(await addresses()), access.add("machine", what).key);
      if (!tty) {
        console.log(line);
        break;
      }
      console.log(`\nTo have the T3 threads of ${ansi.bold(what)} here too, install Board on it and run this there. The key is shown only now.\n`);
      console.log(`${ansi.cyan(line)}\n`);
      break;
    }

    case "invite": {
      // Also while it is closed to other networks: a device of yours that Board doesn't know gets in this way
      const home = loadConfig().url ?? `http://127.0.0.1:${opts.port}`;
      const isOpen = opts.url || loadConfig().network || (await openAt(opts.port))?.length;
      const open = isOpen ? await addresses() : [home];
      const made = access.invite();
      const url = easiest(open);
      if (!tty) {
        console.log(inviteLink(url, made));
        break;
      }
      console.log(`\nOpen this on the device. It works once, for ${CODE_MINUTES} minutes, and the device counts as yours from then on.\n`);
      console.log(`  ${ansi.cyan(inviteLink(url, made))}\n`);
      console.log(`Or open ${ansi.bold(`${url}/signin`)} there and type ${ansi.bold(made.code)}`);
      if (plainest(open) !== url) console.log(ansi.dim(`If that name doesn't open, use ${plainest(open)}`));
      if (isOpen && !opts.url) console.log(ansi.dim(`On your tailnet: ${inviteLink(home, made)}`));
      console.log("");
      break;
    }

    case "remove": {
      if (!what) stop("Usage: board access remove <name or id>");
      const entries = access.list();
      const found = entries.filter((e) => e.id === what);
      if (found.length === 0) found.push(...entries.filter((e) => e.name.toLowerCase() === what.toLowerCase()));
      const devices: KnownDevice[] = access.devices.list().filter((d) => !d.off && (d.id === what || deviceLabel(d).toLowerCase() === what.toLowerCase()));
      if (found.length + devices.length === 0) {
        // It has to be known before it can be marked as not yours
        for (const { node, name, addresses } of await newPhones()) {
          const phone = name.toLowerCase() === what.toLowerCase() && access.devices.phone(node, name, addresses);
          if (phone) devices.push(phone.device);
        }
      }
      if (found.length === 0 && devices.length === 1) {
        access.devices.remove(devices[0]!.id);
        console.log(`${ansi.green("✓")} ${deviceLabel(devices[0]!)} no longer counts as yours.`);
        const left = access.devices.list().some((d) => !d.off) || access.list().some((e) => e.kind === "person") || (await newPhones()).length > 0;
        if (!left) console.log(`  No device of yours is left. Let one in with ${ansi.bold("board access invite")}.`);
        break;
      }
      if (found.length === 0 && devices.length > 1) {
        stop(`There are ${devices.length} called "${what}". Remove one by its ID:\n${devices.map((d) => `  board access remove ${d.id}`).join("\n")}`);
      }
      if (found.length === 0) stop(`Nobody here is called "${what}". See \`board access\`.`);
      if (found.length > 1) {
        stop(`There are ${found.length} called "${what}". Remove one by its ID:\n${found.map((e) => `  board access remove ${e.id}   ${e.kind}, ${e.usedFrom ? `last used from ${e.usedFrom}` : "not used yet"}`).join("\n")}`);
      }
      access.remove(found[0]!.id);
      console.log(`${ansi.green("✓")} ${found[0]!.name} no longer has access.`);
      break;
    }

    case "check": {
      const picked = what === "off" ? "count" : what;
      if (picked && !CHECKS.includes(picked as Check)) stop("Usage: board access check [watch | on | off]");
      if (picked === "on" && access.devices.list().every((d) => d.off) && !access.list().some((e) => e.kind === "person")) {
        stop("Board doesn't know any device of yours yet, so you couldn't answer either. Open it on your phone first, or run `board access invite`.");
      }
      if (picked) access.watch.set(picked as Check);
      console.log(CHECK_WORDS[access.watch.check]);
      const counted = access.watch.counted();
      if (counted.length > 0) {
        console.log(`\nThe last ${COUNTED_DAYS} days:`);
        for (const yours of [true, false]) printCounted(yours ? "From your devices" : "Not from them", counted.filter((c) => c.yours === yours));
      }
      break;
    }

    default:
      stop("Usage: board access [add <name> | add-machine <name> | invite | remove <name or id> | check [watch | on | off]]");
  }
  access.close();
}
