import { lookup } from "node:dns/promises";
import { outwardAddress } from "../server/network";
import { homeNote } from "../shared/home";
import { detectLocalT3Url, getLocalHostname, getTailscaleInfo } from "../shared/tailscale";
import { hasLocalT3 } from "../t3/reader";
import { startRemoteT3Relay } from "../t3/relay";
import { configToChange, saveConfig } from "./config";
import {
  ansi,
  checkLine,
  clockNow,
  kvLine,
  link,
  renderHeaderBox,
  sectionLabel,
} from "./ui";

export interface JoinFlags {
  hubUrl: string;
  port: number;
  host?: string;
  bind?: string;
  key?: string;
}

const addressOf = async (url: string) => {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  return (await lookup(host).catch(() => null))?.address ?? host;
};

const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};

export async function runJoin(flags: JoinFlags): Promise<void> {
  const hubUrl = flags.hubUrl.replace(/\/$/, "");
  const ts = await getTailscaleInfo();

  const { key: agentKey, machine: joined, ...config } = configToChange();
  const before = config.url === hubUrl ? { key: agentKey, machine: joined } : {};
  const key = flags.key ?? (process.env.BOARD_KEY?.trim() || (before.machine?.key ?? before.key));
  const res = await fetch(`${hubUrl}/api/health`, { headers: key ? { authorization: `Bearer ${key}` } : {}, redirect: "error", signal: AbortSignal.timeout(8000) }).catch(() => null);
  const said = ((await res?.json().catch(() => null)) ?? {}) as { error?: string; key?: { kind: string; name: string } };
  if (res?.status === 401) stop(said.error ?? "This board needs a key: BOARD_KEY=<key> board join <url>");
  // Its key says what a machine is called. The board can also be away for a moment, once it is known
  const machine = said.key?.kind === "machine" ? { name: said.key.name, key: key! } : !res && key === before.machine?.key ? before.machine : undefined;
  if (key && !res && !machine) stop(`Can't reach ${hubUrl} from here. Is Board open to this network, and does its computer's firewall let it in?`);
  if (machine && flags.host && flags.host !== machine.name) stop(`This key is for a machine called ${machine.name}. Leave out --host, or ask for a key for ${flags.host}.`);
  const host = machine?.name || flags.host || ts.hostName || getLocalHostname();
  saveConfig({ ...config, url: hubUrl, ...before, ...(machine ? { machine } : key && { key }) });
  if (said.key && !machine) {
    console.log(`Saved. \`board post\`, \`board watch\` and the others here now use ${hubUrl}.`);
    console.log("This is an agent's key, which can't show this machine's T3 threads there. For that your human makes another:");
    console.log("Add a computer in Settings, under Advanced, Other networks, or `board access add-machine <name>` on the board's computer.");
    return;
  }

  console.log("");
  console.log(
    renderHeaderBox({
      title: "BOARD RELAY",
      subtitle: "t3 peer",
      right: host,
    })
  );
  console.log("");

  const note = homeNote();
  if (note) console.log(`${ansi.dim(note)}\n`);

  if (!hasLocalT3()) {
    console.log(checkLine(true, "config", `saved ${hubUrl}`));
    console.log(checkLine(false, "t3", "not installed on this host"));
    console.log("");
    console.log(kvLine("MCP", ansi.cyan(link(`${hubUrl}/mcp`))));
    console.log("");
    return;
  }

  const t3Url = await detectLocalT3Url();
  // With a key it isn't on the tailnet, so be where it can call back: the address this computer has towards it
  const towards = machine ? await outwardAddress(await addressOf(hubUrl)) : null;
  const relayPublicUrl = towards ? `http://${towards}:${flags.port}` : ts.available && ts.dnsName ? `http://${ts.dnsName}:${flags.port}` : null;

  const relay = startRemoteT3Relay({
    hubUrl,
    host,
    t3Url,
    relayPort: flags.port,
    relayPublicUrl,
    key: machine?.key,
    bind: flags.bind ?? towards ?? (ts.available ? ts.ipv4 : null) ?? "127.0.0.1",
  });

  console.log(checkLine(true, "hub", hubUrl));
  console.log(checkLine(true, "t3 watcher", "mirroring local statev2.sqlite"));
  console.log(checkLine(true, "action relay", relay.relayUrl));
  console.log("");
  console.log(sectionLabel("Endpoints"));
  console.log(kvLine("UI", ansi.bold(link(hubUrl))));
  console.log(kvLine("MCP", ansi.cyan(link(`${hubUrl}/mcp`))));
  if (t3Url) console.log(kvLine("T3", ansi.dim(link(t3Url))));
  console.log("");
  console.log(`${ansi.gray(clockNow())}  ${ansi.dim("Syncing every 4s. Press Ctrl+C to stop.")}`);

  const shutdown = () => {
    relay.stop();
    console.log(`\n${ansi.gray(clockNow())}  ${ansi.dim("Relay stopped.")}`);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
