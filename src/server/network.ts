/** Listening on other private networks: which addresses, and being found on them. */
import { createPrivateKey, X509Certificate } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { bareIp, isLoopback, isPrivate, isTailnet } from "../shared/addresses";

export interface NetworkOptions {
  /** One address of this computer. Left out, every private one it has. */
  address?: string;
  /** Files with a certificate and its key, for https. */
  cert?: string;
  certKey?: string;
}

/** IPv4 addresses on private networks, the one that leads out of the house first. Tailscale has its own way in. */
export async function privateAddresses(interfaces = networkInterfaces()): Promise<string[]> {
  const all = Object.values(interfaces)
    .flatMap((list) => list ?? [])
    .filter(({ family, internal, address }) => family === "IPv4" && !internal && isPrivate(address) && !isTailnet(address))
    .map(({ address }) => address);
  const main = await outwardAddress();
  return [...new Set(all)].sort((a, b) => Number(b === main) - Number(a === main));
}

/** The address this computer has towards another one. Nothing is sent to find out. */
export function outwardAddress(to = "192.0.2.1"): Promise<string | null> {
  return new Promise((done) => {
    const socket = createSocket(to.includes(":") ? "udp6" : "udp4");
    const end = (ip: string | null) => {
      socket.close();
      done(ip);
    };
    socket.once("error", () => end(null));
    socket.connect(9, to, () => end(socket.address().address));
  });
}

export interface Listening {
  /** Where the listener without a key goes. */
  hostname: string;
  network?: NetworkOptions;
  /** What to tell whoever starts it. */
  note?: string;
  /** Why it can't be done. */
  refused?: string;
  /** Why it can't be done yet. */
  later?: string;
}

/**
 * What to listen on. Without a key only on localhost and on this computer's own Tailscale address.
 * `--bind` used to open the board to whatever address it was given.
 */
export function whereToListen(ask: {
  bind?: string;
  network?: NetworkOptions;
  /** Where it listens when nobody says. */
  usual: string;
  tailscaleIps: string[];
  /** Tailscale is here but not connected, so it can't say which ones it has. */
  tailscaleOff?: boolean;
  /** The addresses this computer has. */
  own: string[];
}): Listening {
  const { usual, network } = ask;
  const check = (option: string, ip: string): string | null => {
    if (ip === "localhost" || isLoopback(ip) || isPrivate(ip)) return null;
    if (!/^[\d.]+$|:/.test(ip)) return `${option} needs an IP address, and "${ip}" isn't one.`;
    return `${ip} is not a private address, so ${option} would put Board on the internet. It only opens on private networks.`;
  };
  if (network?.address) {
    const refused = check("--network", network.address);
    if (refused) return { hostname: usual, refused };
    if (network.address === "localhost" || isLoopback(network.address)) {
      return { hostname: usual, refused: "Localhost is always open to this computer. --network is for other networks." };
    }
  }
  const bind = ask.bind && bareIp(ask.bind);
  if (!bind) return { hostname: usual, network };
  const everywhere = bind === "0.0.0.0" || /^[0:]+$/.test(bind);
  const refused = everywhere ? null : check("--bind", bind);
  if (refused) return { hostname: usual, network, refused };
  if (bind === "localhost" || isLoopback(bind)) return { hostname: bind, network };
  // Only Tailscale has the IPv6 range, but others use its IPv4 one as well. So it has to say that it is its own
  if (isTailnet(bind)) {
    if (bind.includes(":") || ask.tailscaleIps.includes(bind)) return { hostname: bind, network };
    if (ask.tailscaleOff && !ask.own.includes(bind)) {
      return { hostname: usual, network, later: `There is no ${bind} on this computer yet, and Tailscale isn't connected. Connect it and start Board again.` };
    }
  }
  return {
    hostname: usual,
    network: network ?? (everywhere ? {} : { address: bind }),
    note: `--bind ${bind} used to let in everyone on that network. Now they need a key. Make one with \`board access add <name>\` for an agent, or \`board access invite\` for a person.`,
  };
}

interface Certificate {
  tls: { cert: string; key: string };
  /** The names and addresses it is for, without the ones with a star. */
  names: string[];
}

/** The certificate to use, null when none was asked for, or what is wrong with it. */
export function readCertificate({ cert, certKey }: NetworkOptions): Certificate | string | null {
  if (!cert && !certKey) return null;
  if (!cert || !certKey) return "--cert and --cert-key go together.";
  const read = <T>(file: string, what: string, use: (text: string) => T): T | string => {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? `There is no file at ${file}.` : `${file} can't be read: ${err instanceof Error ? err.message : err}`;
    }
    try {
      return use(text);
    } catch {
      return `${file} is no ${what} that Board can use. It takes PEM files, without a password.`;
    }
  };
  const its = read(cert, "certificate", (text) => ({ text, x509: new X509Certificate(text) }));
  if (typeof its === "string") return its;
  try {
    void its.x509.publicKey;
  } catch {
    return `${cert} has a kind of key that Board can't read. The openssl that comes with macOS makes those for elliptic curves. Make both files again with \`-newkey rsa:2048\`, or add \`-pkeyopt ec_param_enc:named_curve\`.`;
  }
  const key = read(certKey, "key", (text) => ({ text, fits: its.x509.checkPrivateKey(createPrivateKey(text)) }));
  if (typeof key === "string") return key;
  if (!key.fits) return `The key in ${certKey} isn't the one for the certificate in ${cert}.`;
  return { tls: { cert: its.text, key: key.text }, names: namesOn(its.x509) };
}

function namesOn({ subjectAltName }: X509Certificate): string[] {
  const names = subjectAltName ?? "";
  return names
    .split(/,\s*/)
    .map((name) => /^(?:DNS|IP Address):(.+)$/.exec(name)?.[1] ?? "")
    .filter((name) => name && !name.includes("*") && name !== "localhost" && !isLoopback(name));
}

const inUrl = (ip: string) => (ip.includes(":") ? `[${ip}]` : ip);

export interface NetworkSetup extends NetworkOptions {
  port: number;
  fetch: (req: Request, server: ReturnType<typeof Bun.serve>) => Response | Promise<Response>;
  /** Which addresses to be on. The ones this computer has, unless a test says otherwise. */
  find?: () => Promise<string[]>;
  /** Leaves out `board.local`. */
  unnamed?: boolean;
  /** What gives it that name and where it then leads. The system's own, unless a test says otherwise. */
  naming?: Naming;
  every?: number;
}

/**
 * The listeners on other networks. Networks come and go: Wi-Fi is often not there yet when a computer
 * starts, and a laptop moves. So it keeps looking, and opens and closes them as addresses change.
 */
export class NetworkListeners {
  readonly servers = new Map<string, ReturnType<typeof Bun.serve>>();
  /** Why it is open nowhere, when that isn't for lack of a network. */
  problem: string | null = null;
  private failed = new Map<string, string>();
  private cert: Certificate | null = null;
  private name: PublishedName | null = null;
  private timer: ReturnType<typeof setInterval>;
  private stopped = false;
  /** Done once the first round is over. */
  readonly ready: Promise<void>;

  constructor(private setup: NetworkSetup) {
    this.ready = this.look();
    this.timer = setInterval(() => void this.look(), setup.every ?? 15_000);
  }

  private async look(): Promise<void> {
    const { address, find, port, fetch } = this.setup;
    if (!this.cert) {
      const read = readCertificate(this.setup);
      const problem = typeof read === "string" ? read : null;
      if (problem && problem !== this.problem) console.error(`Board isn't open to other networks: ${problem}`);
      this.problem = problem;
      // Never without https when that was asked for. The rest of the board goes on, and it tries again
      if (typeof read === "string") return;
      this.cert = read;
    }
    const tls = this.cert?.tls;
    const there = await (find ?? privateAddresses)();
    const own = address ? Object.values(networkInterfaces()).flatMap((list) => list ?? []).map((i) => i.address) : [];
    if (this.stopped) return;
    const wanted = address ? own.filter((ip) => ip === address) : there;
    for (const [ip, server] of this.servers) {
      if (wanted.includes(ip)) continue;
      server.stop(true);
      this.servers.delete(ip);
    }
    for (const ip of wanted) {
      if (this.servers.has(ip)) continue;
      try {
        this.servers.set(ip, Bun.serve({ hostname: ip, port, idleTimeout: 120, development: false, tls, fetch }));
        this.failed.delete(ip);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        if (this.failed.get(ip) !== why) console.error(`Board can't open on ${ip}: ${why}`);
        this.failed.set(ip, why);
      }
    }
    const [first] = wanted.filter((ip) => this.servers.has(ip));
    if (this.setup.unnamed || tls || this.name?.ip === first) return;
    this.name?.stop();
    this.name = first ? new PublishedName("board.local", first, this.servers.get(first)!.port!, this.setup.naming) : null;
  }

  /** Where the board can be opened, the easiest one first. */
  addresses(): string[] {
    const open = [...this.servers].map(([ip, server]) => [inUrl(ip), server.port] as const);
    if (open.length === 0) return [];
    const port = open[0]![1];
    const names = this.cert ? this.cert.names.map(bareIp).map(inUrl) : this.name?.works ? [this.name.name] : [];
    const urls = [...names.map((name) => [name, port] as const), ...open].map(([host, p]) => `${this.cert ? "https" : "http"}://${host}:${p}`);
    return [...new Set(urls)];
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.name?.stop();
    for (const server of this.servers.values()) server.stop(true);
    this.servers.clear();
  }
}

interface Naming {
  command: (name: string, ip: string, port: number) => string[];
  leadsTo: (name: string) => Promise<string | null>;
}
const systemNaming: Naming = {
  command: (name, ip, port) =>
    process.platform === "darwin"
      ? ["/usr/bin/dns-sd", "-P", "Board", "_http._tcp", "local", String(port), name, ip]
      : ["avahi-publish", "-a", "-R", name, ip],
  leadsTo: (name) => lookup(name, 4).then(({ address }) => address, () => null),
};

/** A name for an address on the local network, by the program the system has for that. */
class PublishedName {
  /** Once it leads here. It doesn't when another machine has it, or without such a program. */
  works = false;
  private child: ReturnType<typeof Bun.spawn> | null = null;
  private stopped = false;

  constructor(
    readonly name: string,
    readonly ip: string,
    port: number,
    private naming = systemNaming
  ) {
    const command = naming.command(name, ip, port);
    if (!Bun.which(command[0]!)) return;
    void this.publish(command).catch(() => {});
  }

  private async publish(command: string[]): Promise<void> {
    // Two computers can't share it. Whoever was first keeps it
    const taken = await this.naming.leadsTo(this.name);
    if (this.stopped || (taken && taken !== this.ip)) return;
    this.child = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    for (let tries = 0; tries < 5 && !this.works && !this.stopped; tries++) {
      await Bun.sleep(1000);
      this.works = (await this.naming.leadsTo(this.name)) === this.ip;
    }
  }

  stop(): void {
    this.stopped = true;
    this.works = false;
    this.child?.kill();
  }
}
