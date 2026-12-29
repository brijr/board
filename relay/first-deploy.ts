/**
 * Puts this online for the first time, together with its secrets:
 *
 *   bun first-deploy.ts <AuthKey_ABCDE12345.p8> <team ID> <the app's bundle ID>
 *
 * They are in a file that only you can read, for as long as wrangler needs it. What this prints are their names
 * and lengths. Later it is `bunx wrangler@4 deploy`: this makes a new PASS_KEY, which ends every pass there is.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const FILE = path.join(import.meta.dir, "secrets.json");
const APPLE = "https://api.push.apple.com";

const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};

const [file = "", team = "", topic = "", ...more] = process.argv.slice(2);
if (!topic || more.length > 0) stop("Usage: bun first-deploy.ts <AuthKey_ABCDE12345.p8> <team ID> <the app's bundle ID>");
const keyId = /^AuthKey_([A-Z0-9]{10})\.p8$/.exec(path.basename(file))?.[1] ?? stop("The key file must be called as Apple named it, AuthKey_….p8.");
if (!/^[A-Z0-9]{10}$/.test(team)) stop("A team ID has 10 letters and digits.");
if (!/^[A-Za-z0-9.-]+$/.test(topic) || /^com\.(yourname|example)\./.test(topic)) stop("That isn't the bundle ID of an app.");

function readKey(): string {
  try {
    return readFileSync(file, "utf8").trim();
  } catch (err) {
    return stop(`Can't read the key file: ${(err as NodeJS.ErrnoException).code}`);
  }
}
const key = readKey();
if (!key.startsWith("-----BEGIN PRIVATE KEY-----") || !key.endsWith("-----END PRIVATE KEY-----")) stop("That file isn't a key from Apple.");

const secrets = {
  APNS_KEY: key,
  APNS_KEY_ID: keyId,
  APNS_TEAM: team,
  APNS_TOPIC: topic,
  APNS_SERVER: APPLE,
  PASS_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
};

let wrangler: Bun.Subprocess | undefined;
const remove = () => rmSync(FILE, { force: true });
// However this ends, short of being killed outright. The next run removes what that leaves
process.on("exit", remove);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    remove();
    wrangler?.kill();
    process.exit(1);
  });
}

// One that is there already may be open to others, and would stay so
remove();
writeFileSync(FILE, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
for (const [name, value] of Object.entries(secrets)) console.log(`${name}: ${value.length} characters`);
wrangler = Bun.spawn(["bunx", "wrangler@4", "deploy", "--secrets-file", FILE], { cwd: import.meta.dir, stdio: ["inherit", "inherit", "inherit"] });
process.exit(await wrangler.exited);
