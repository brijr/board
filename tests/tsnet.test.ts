import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBoardServer } from "../src/server";
import { PeerLookup } from "../src/server/peers";
import type { DevicesState } from "../src/shared/devices";
import { ensureTsnetBinary, startTsnetProxy, tsnetSourceDir } from "../src/shared/tsnet";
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
  // Nothing else, since a real Go can be in any other folder, also in /bin
  Object.assign(process.env, { BOARD_HOME: dir, PATH: tools });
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

test("a helper that a killed board left behind is ended, and nothing else is", async () => {
  const dir = tempDir();
  process.env.BOARD_HOME = dir;
  mkdirSync(path.join(dir, "bin"));
  const program = path.join(dir, "bin", "board-tsnet");
  writeFileSync(program, `#!/bin/sh\necho "READY https://$2.tail-a.ts.net"\nexec /bin/sleep 60\n`, { mode: 0o755 });
  const command = (name: string, file = program) => `${file} --hostname ${name} --dir ${path.join(dir, "tsnet", name)} --target http://127.0.0.1:1`;
  /** Something that goes by this in the list of processes, with nobody above it, or with this test. */
  const start = (name: string, alone = true) => {
    const pidFile = path.join(dir, "pid");
    const run = `echo $$ > "$1"; exec -a "$0" /bin/sleep 60`;
    if (!alone) return Bun.spawn(["/bin/bash", "-c", run, name, pidFile], { stdio: ["ignore", "ignore", "ignore"] }).pid;
    Bun.spawnSync(["/bin/bash", "-c", `/bin/bash -c '${run}' "$0" "$1" >/dev/null 2>&1 & while [ ! -s "$1" ]; do /bin/sleep 0.02; done`, name, pidFile]);
    const pid = Number(readFileSync(pidFile, "utf8"));
    rmSync(pidFile);
    return pid;
  };
  const above = (pid: number) => Bun.spawnSync(["/bin/ps", "-o", "ppid=", "-p", String(pid)]).stdout.toString().trim();
  const leftover = start(command("board"));
  const others = [
    start(command("bodo")),
    start(command("board", path.join(dir, "elsewhere", "board-tsnet"))),
    start(`sh -c ${command("board")}`),
    start(command("board"), false),
  ];
  try {
    await Bun.sleep(100);
    if (above(leftover) !== "1") return console.warn("Something else than process 1 takes over here, so leftover helpers are left alone.");
    const node = await startTsnetProxy({ hostname: "board", target: "http://127.0.0.1:2", key: "k" });
    expect(above(leftover)).toBe("");
    expect(others.map((pid) => above(pid) !== "")).toEqual([true, true, true, true]);
    expect(await node.ready).toMatchObject({ ok: true });
    node.stop();
  } finally {
    for (const pid of [leftover, ...others]) {
      try {
        process.kill(pid);
      } catch {
        // Ended already
      }
    }
  }
}, 15_000);

/** Starts Board as the service does, with stand-ins for Tailscale and the helper. `board` is up once `approved` is there. */
async function startUp(names: string, url: string, phone?: string) {
  const dir = tempDir();
  const script = (file: string, text: string) => writeFileSync(path.join(dir, file), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  mkdirSync(path.join(dir, "bin"));
  mkdirSync(path.join(dir, "tools"));
  script("bin/board-tsnet", `[ "$2" = board ] && while [ ! -f "${dir}/approved" ]; do /bin/sleep 0.05; done\necho "READY https://$2.tail-a.ts.net"\nexec /bin/sleep 60`);
  script("tools/tailscale", `echo '{"BackendState":"Running","MagicDNSSuffix":"tail-a.ts.net","Self":{"DNSName":"studio.tail-a.ts.net.","HostName":"studio","UserID":1,"TailscaleIPs":["100.64.0.1"]},"Peer":{"p":{"ID":"nPhone","DNSName":"iphone.tail-a.ts.net.","OS":"iOS","UserID":1,"TailscaleIPs":["${phone ?? "100.64.0.9"}"]}}}'`);
  const config = path.join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ url }));
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = free.port;
  await free.stop(true);
  const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "../bin/board.ts"), "up", "--service", "--no-t3", "--port", String(port), "--name", names], {
    env: { PATH: `${dir}/tools:${path.dirname(process.execPath)}`, HOME: dir, BOARD_HOME: dir, T3CODE_HOME: `${dir}/t3` },
    stdout: "ignore",
    stderr: "ignore",
  });
  /** What agents are told, and what the command line uses. */
  const at = async () => {
    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((res) => res.json() as Promise<{ mcpUrl: string }>, () => null);
    return [health?.mcpUrl, JSON.parse(readFileSync(config, "utf8")).url];
  };
  const until = async (name: string) => {
    const want = [`https://${name}.tail-a.ts.net/mcp`, `https://${name}.tail-a.ts.net`];
    for (let tries = 0; tries < 100 && !Bun.deepEquals(await at(), want); tries++) await Bun.sleep(50);
    expect(await at()).toEqual(want);
  };
  return { base: `http://127.0.0.1:${port}`, until, approve: () => writeFileSync(path.join(dir, "approved"), ""), stop: async () => (proc.kill(), await proc.exited) };
}

test("a new name counts once it is approved, and the one from before until then", async () => {
  // The second has no idea of the first yet, as after a move from another computer
  for (const url of ["https://bodo.tail-a.ts.net", "http://127.0.0.1:3333"]) {
    const board = await startUp("board,bodo", url);
    try {
      await board.until("bodo");
      await Bun.sleep(300);
      await board.until("bodo");
      board.approve();
      await board.until("board");
    } finally {
      await board.stop();
    }
  }
}, 30_000);

test("once Board has its own helper, no other program here can say that it passes on the phone", async () => {
  const board = await startUp("board", "http://127.0.0.1:3333", "100.64.0.9");
  try {
    board.approve();
    await board.until("board");
    const as = async (headers: Record<string, string>) =>
      ((await (await fetch(`${board.base}/api/devices`, { headers })).json()) as DevicesState).you;
    expect(await as({ "x-forwarded-for": "100.64.0.9" })).toBeNull();
    expect(await as({ "x-forwarded-for": "100.64.0.9", "x-board-helper": "guess" })).toBeNull();
  } finally {
    await board.stop();
  }
}, 15_000);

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
