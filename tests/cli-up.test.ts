import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describePortConflict, ensureWebBuilt, isPortInUseError, localOnlyPhoneHint, portConflictTarget } from "../src/cli/up";
import { startBoardServer } from "../src/server";

const cli = path.resolve(import.meta.dir, "..", "bin", "board.ts");

function runCli(...args: string[]) {
  const done = Bun.spawnSync([process.execPath, "run", cli, ...args], {
    env: { ...process.env, NO_COLOR: "1" },
  });
  return {
    code: done.exitCode,
    out: done.stdout.toString(),
    err: done.stderr.toString(),
  };
}

describe("board CLI help and guessed commands", () => {
  test("--help and post errors include todo as a state", () => {
    const help = runCli("--help");
    expect(help.code).toBe(0);
    expect(help.out).toContain("working | blocked | needs-you | todo | done | note");

    const empty = runCli("post");
    expect(empty.code).toBe(1);
    expect(empty.err).toContain("todo");

    const bad = runCli("post", "hi", "--state", "bogus");
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("working, blocked, needs-you, todo, done, note");
  });

  test("guessed commands print one plain line instead of a help dump", () => {
    for (const [cmd, want] of [
      ["down", "Ctrl+C"],
      ["stop", "Ctrl+C"],
      ["update", "https://board.systems/install"],
      ["uninstall", "~/.board"],
    ] as const) {
      const res = runCli(cmd);
      expect(res.code).toBe(1);
      expect(res.out).toBe("");
      expect(res.err.trim().split("\n")).toHaveLength(1);
      expect(res.err).toContain(want);
    }
  });
});

describe("board up messages", () => {
  test("localOnlyPhoneHint guides single-computer users without Tailscale", () => {
    expect(localOnlyPhoneHint("http://127.0.0.1:3333", false)).toContain("Tailscale");
    expect(localOnlyPhoneHint("http://127.0.0.1:3333", false)).toContain("board network on");
    expect(localOnlyPhoneHint("http://127.0.0.1:3333", true)).toBeNull();
    expect(localOnlyPhoneHint("https://studio.example.ts.net:8443", false)).toBeNull();
  });

  test("describePortConflict identifies Board vs another program", async () => {
    // 1. Another program holds the port
    const other = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("hello"),
    });
    try {
      const msg = await describePortConflict(other.port!, "127.0.0.1");
      expect(msg).toContain(`Port ${other.port} is already in use by another program.`);
      expect(msg).toContain(`--port ${other.port! + 1}`);
    } finally {
      other.stop(true);
    }

    // 2. Board itself holds the port
    const board = startBoardServer({
      port: 0,
      hostname: "127.0.0.1",
      dbPath: ":memory:",
      hubHost: "studio",
      boardUrl: "http://127.0.0.1:3333",
      maintenance: false,
    });
    try {
      const port = board.server.port!;
      const msg = await describePortConflict(port, "127.0.0.1");
      expect(msg).toBe(`Board is already running on port ${port} (http://127.0.0.1:3333).`);
    } finally {
      board.stop();
    }
  });

  test("isPortInUseError recognizes EADDRINUSE errors", () => {
    expect(isPortInUseError({ code: "EADDRINUSE" })).toBe(true);
    expect(isPortInUseError({ errno: -98 })).toBe(true);
    expect(isPortInUseError({ errno: -48 })).toBe(true);
    expect(isPortInUseError(new Error("Failed to start server. Is port 3333 in use?"))).toBe(true);
    expect(isPortInUseError(new Error("something else"))).toBe(false);
  });

  test("startBoardServer throws EADDRINUSE cleanly on a taken port and describePortConflict explains it", async () => {
    const other = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("busy"),
    });
    try {
      let caught: unknown = null;
      try {
        startBoardServer({
          port: other.port!,
          hostname: "127.0.0.1",
          dbPath: ":memory:",
          hubHost: "studio",
          maintenance: false,
        });
      } catch (err) {
        caught = err;
      }
      expect(isPortInUseError(caught)).toBe(true);
      const target = portConflictTarget(caught, 3333, "127.0.0.1");
      expect(target).toEqual({ port: other.port!, hostname: "127.0.0.1", scope: undefined });
      const line = await describePortConflict(target.port, target.hostname, target.scope);
      expect(line.split("\n")).toHaveLength(1);
      expect(line).toContain(`Port ${other.port} is already in use by another program.`);
      expect(line).toContain(`--port ${other.port! + 1}`);
    } finally {
      other.stop(true);
    }
  });

  test("a taken scoped listener port reports the scoped port rather than the main port", async () => {
    const busy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("busy"),
    });
    const scopedPort = busy.port!;
    try {
      let caught: unknown = null;
      try {
        startBoardServer({
          port: 0,
          hostname: "127.0.0.1",
          dbPath: ":memory:",
          hubHost: "studio",
          maintenance: false,
          scopedListeners: [
            { name: "work", port: scopedPort, hostname: "127.0.0.1", hosts: ["laptop"], repos: ["orders"] },
          ],
        });
      } catch (err) {
        caught = err;
      }
      expect(isPortInUseError(caught)).toBe(true);
      const target = portConflictTarget(caught, 3333, "127.0.0.1");
      expect(target).toEqual({ port: scopedPort, hostname: "127.0.0.1", scope: "work" });
      const line = await describePortConflict(target.port, target.hostname, target.scope);
      expect(line).toContain(`Port ${scopedPort}`);
      expect(line).toContain('scope "work"');
      expect(line).not.toContain("3333");
    } finally {
      busy.stop(true);
    }
  });

  test("ensureWebBuilt runs process.execPath even when bun is not on PATH", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "board-build-"));
    const prevPath = process.env.PATH;
    try {
      mkdirSync(path.join(dir, "scripts"), { recursive: true });
      writeFileSync(
        path.join(dir, "scripts", "build-web.ts"),
        `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist/web", { recursive: true });
writeFileSync("dist/web/index.html", "ok");
`
      );
      process.env.PATH = "/usr/bin:/bin";
      await ensureWebBuilt(dir);
      expect(existsSync(path.join(dir, "dist", "web", "index.html"))).toBe(true);
      expect(readFileSync(path.join(dir, "dist", "web", "index.html"), "utf8")).toBe("ok");
    } finally {
      process.env.PATH = prevPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
