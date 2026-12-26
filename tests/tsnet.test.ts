import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureTsnetBinary } from "../src/shared/tsnet";

const env = { ...process.env };
const dirs: string[] = [];
afterEach(() => {
  for (const name of ["BOARD_HOME", "PATH"]) env[name] === undefined ? delete process.env[name] : (process.env[name] = env[name]);
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "board-tsnet-"));
  dirs.push(dir);
  return dir;
};

/** A home with a helper from an earlier version, and a `go` that does this with the file it should make. */
function withGo(script: string | null, helper: string | null = "old helper") {
  const dir = tempDir();
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const file = path.join(bin, "board-tsnet");
  if (helper !== null) {
    writeFileSync(file, helper);
    utimesSync(file, 1000, 1000);
  }
  const tools = path.join(dir, "tools");
  mkdirSync(tools);
  if (script !== null) writeFileSync(path.join(tools, "go"), `#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\nout="$2"\n${script}\n`, { mode: 0o755 });
  Object.assign(process.env, { BOARD_HOME: dir, PATH: `${tools}:/bin` });
  return { file, left: () => readdirSync(bin) };
}

test("a helper that can't be built anew leaves the one that is there in use", async () => {
  for (const [go, why] of [['echo half > "$out"; echo "no network" >&2; exit 1', "no network"], [null, "Go is required"]] as const) {
    const { file, left } = withGo(go);
    const got = await ensureTsnetBinary();
    expect(got).toMatchObject({ ok: true, binPath: file, old: true });
    expect(got.error).toContain(why);
    expect([readFileSync(file, "utf8"), left()]).toEqual(["old helper", ["board-tsnet"]]);
  }
  const none = withGo('echo half > "$out"; echo "no network" >&2; exit 1', null);
  expect(await ensureTsnetBinary()).toMatchObject({ ok: false, error: "no network" });
  expect(existsSync(none.file)).toBe(false);
});

test("one that is built takes its place", async () => {
  const { file, left } = withGo('echo new > "$out"');
  expect(await ensureTsnetBinary()).toEqual({ ok: true, binPath: file });
  expect([readFileSync(file, "utf8"), left()]).toEqual(["new\n", ["board-tsnet"]]);
});
