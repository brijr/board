import { afterEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const KEY = "-----BEGIN PRIVATE KEY-----\nTOPSECRETTOPSECRET\n-----END PRIVATE KEY-----\n";

/** The script on its own, with a wrangler that writes down what it is given and then does `then`. */
function setUp(then: string) {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "board-relay-")));
  folders.push(folder);
  const at = (name: string) => path.join(folder, name);
  copyFileSync(new URL("../relay/first-deploy.ts", import.meta.url), at("first-deploy.ts"));
  writeFileSync(at("AuthKey_ABCDE12345.p8"), KEY);
  const file = `"${at("secrets.json")}"`;
  writeFileSync(at("bunx"), `#!/bin/sh\necho "$@" > "${at("args")}"\nls -l ${file} > "${at("mode")}"\ncp ${file} "${at("given")}"\n${then}\n`);
  chmodSync(at("bunx"), 0o755);
  const run = (...args: string[]) =>
    Bun.spawn([process.execPath, at("first-deploy.ts"), ...args], {
      env: { ...process.env, PATH: `${folder}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    });
  return { at, run, deploy: () => run(at("AuthKey_ABCDE12345.p8"), "TEAM123456", "com.acme.board") };
}
const said = async (child: ReturnType<ReturnType<typeof setUp>["run"]>) =>
  (await new Response(child.stdout as ReadableStream).text()) + (await new Response(child.stderr as ReadableStream).text());

test.each([
  ["works", 0],
  ["fails", 7],
])("the secrets are only there while wrangler needs them, when it %s", async (_, code) => {
  const { at, deploy } = setUp(`exit ${code}`);
  // Left behind by something else, and open to everybody
  writeFileSync(at("secrets.json"), "old", { mode: 0o644 });
  const child = deploy();
  const words = await said(child);
  expect(await child.exited).toBe(code);
  expect(existsSync(at("secrets.json"))).toBe(false);

  expect(readFileSync(at("mode"), "utf8")).toStartWith("-rw-------");
  expect(readFileSync(at("args"), "utf8").trim()).toBe(`wrangler@4 deploy --secrets-file ${at("secrets.json")}`);
  const given = JSON.parse(readFileSync(at("given"), "utf8"));
  const { secrets } = Bun.JSONC.parse(readFileSync(new URL("../relay/wrangler.jsonc", import.meta.url), "utf8")) as { secrets: { required: string[] } };
  expect(Object.keys(given).sort()).toEqual(secrets.required.sort());
  expect(given).toMatchObject({ APNS_KEY: KEY.trim(), APNS_KEY_ID: "ABCDE12345", APNS_TEAM: "TEAM123456", APNS_SERVER: "https://api.push.apple.com" });
  expect(Buffer.from(given.PASS_KEY, "base64")).toHaveLength(32);

  expect(words).toContain("PASS_KEY: 44 characters");
  for (const secret of ["TOPSECRET", given.PASS_KEY]) expect(words).not.toContain(secret);
});

test.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("nor is anything left when it is stopped with %s", async (signal) => {
  const { at, deploy } = setUp(`touch "$(dirname "$0")/ready"\nexec sleep 20`);
  const child = deploy();
  while (!existsSync(at("ready"))) await Bun.sleep(10);
  expect(existsSync(at("secrets.json"))).toBe(true);
  child.kill(signal);
  expect(await child.exited).not.toBe(0);
  expect(existsSync(at("secrets.json"))).toBe(false);
});

test("it asks for what it needs before it writes anything", async () => {
  const { at, run } = setUp("exit 0");
  writeFileSync(at("AuthKey_BROKEN1234.p8"), "nothing");
  for (const args of [
    [],
    [at("AuthKey_ABCDE12345.p8"), "TEAM123456"],
    [at("AuthKey_ABCDE12345.p8"), "team", "com.acme.board"],
    [at("AuthKey_ABCDE12345.p8"), "TEAM123456", "com.yourname.board"],
    [at("AuthKey_MISSING123.p8"), "TEAM123456", "com.acme.board"],
    [at("AuthKey_BROKEN1234.p8"), "TEAM123456", "com.acme.board"],
    [at("key.p8"), "TEAM123456", "com.acme.board"],
  ]) {
    const child = run(...args);
    expect(await said(child)).not.toContain("TOPSECRET");
    expect(await child.exited).toBe(1);
  }
  expect([existsSync(at("args")), existsSync(at("secrets.json"))]).toEqual([false, false]);
});
