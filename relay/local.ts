/**
 * Runs this on your computer, with a key that nobody has and a stand-in for Apple:
 *
 *   bun local.ts [port]
 *
 * The stand-in knows every phone but those that start with `00`, and writes down what it gets. Without this,
 * `wrangler dev` has no secrets and sends nothing. Whoever wants Apple itself says so in `.dev.vars`, which
 * then has to have all of them.
 */
const port = process.argv[2] ?? "8787";

const apple = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const phone = new URL(req.url).pathname.split("/").at(-1)!;
    console.log(`Apple would get, for ${phone.slice(0, 8)}…: ${await req.text()}`);
    return phone.startsWith("00") ? Response.json({ reason: "BadDeviceToken" }, { status: 400 }) : new Response();
  },
});

const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const key = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
const secrets = {
  APNS_KEY: `-----BEGIN PRIVATE KEY-----\n${key}\n-----END PRIVATE KEY-----`,
  APNS_KEY_ID: "MADEUPKEY1",
  APNS_TEAM: "MADEUPTEAM",
  APNS_TOPIC: "com.example.board",
  APNS_SERVER: `http://127.0.0.1:${apple.port}`,
  PASS_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
};
const wrangler = Bun.spawn(["bunx", "wrangler@4", "dev", "--ip", "127.0.0.1", "--host", `127.0.0.1:${port}`, "--port", port], {
  cwd: import.meta.dir,
  env: { ...process.env, ...secrets },
  stdio: ["inherit", "inherit", "inherit"],
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => wrangler.kill());
process.exit(await wrangler.exited);
