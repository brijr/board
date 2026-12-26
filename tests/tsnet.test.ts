import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBoardServer } from "../src/server";
import { PeerLookup } from "../src/server/peers";
import { ensureTsnetBinary, tsnetSourceDir } from "../src/shared/tsnet";
import "./loopback";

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

/** Sends requests through the helper's own proxy, from addresses of our choosing. */
const TRY = `package main

import (
	"fmt"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
)

func main() {
	target, _ := url.Parse(os.Args[1])
	proxy := newProxy(target, os.Args[2])
	for _, arg := range os.Args[3:] {
		ip, header, _ := strings.Cut(arg, " ")
		req := httptest.NewRequest("GET", "https://board.example.ts.net/api/health", nil)
		req.RemoteAddr = ip
		if name, value, ok := strings.Cut(header, "="); ok {
			req.Header.Set(name, value)
		}
		res := httptest.NewRecorder()
		proxy.ServeHTTP(res, req)
		fmt.Println(arg, res.Code)
	}
}
`;

test("through the helper everyone on its tailnet is at home, whatever they say about themselves", async () => {
  const go = Bun.which("go");
  if (!go) return console.warn("No Go here, so the helper isn't tested.");
  const dir = tempDir();
  copyFileSync(path.join(tsnetSourceDir(), "proxy.go"), path.join(dir, "proxy.go"));
  writeFileSync(path.join(dir, "main.go"), TRY);
  // This computer is on another tailnet, or on none of these
  const peers = new PeerLookup(async () => new Map([["100.64.0.1", { name: "studio", self: true }]]));
  const board = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio", peers });
  try {
    const through = async (key: string, callers: string[]) => {
      const proc = Bun.spawn([go, "run", "main.go", "proxy.go", `http://127.0.0.1:${board.server.port}`, key, ...callers], {
        cwd: dir,
        env: { ...process.env, GO111MODULE: "off", GOTOOLCHAIN: "local" },
      });
      return (await new Response(proc.stdout).text()).trim().split("\n");
    };
    const said = ["", "X-Real-IP=8.8.8.8", "Forwarded=for=8.8.8.8", "X-Forwarded-For=8.8.8.8", "X-Board-Helper=x"];
    const home = ["100.101.1.1:5", "[fd7a:115c:a1e0::9]:5"].flatMap((ip) => said.map((header) => `${ip} ${header}`));
    const outside = ["X-Forwarded-For=127.0.0.1", "X-Real-IP=127.0.0.1"].map((header) => `192.168.1.9:5 ${header}`);
    expect(await through(board.helper.key, [...home, ...outside])).toEqual([...home.map((c) => `${c} 200`), ...outside.map((c) => `${c} 401`)]);
    expect(await through("another", [`100.101.1.1:5 X-Board-Helper=${board.helper.key}`])).toEqual([`100.101.1.1:5 X-Board-Helper=${board.helper.key} 401`]);
  } finally {
    board.stop();
  }
}, 60_000);
