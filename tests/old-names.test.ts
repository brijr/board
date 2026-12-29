import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBoardServer } from "../src/server";
import { homeNote, homes, ownFile } from "../src/shared/home";
import type { BoardState } from "../src/shared/types";

// The app was called Bodo at first. Whoever has it from then must not notice more than the new name.

const dirs: string[] = [];
const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function tempHome(files: Record<string, string> = {}): string {
  const home = mkdtempSync(path.join(os.tmpdir(), "board-home-"));
  dirs.push(home);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    writeFileSync(path.join(home, file), text);
  }
  return home;
}

/** Without what this computer has set, and with a `launchctl` and a `tailscale` that touch nothing. */
function bare(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const fakes = path.join(home, "fakes");
  mkdirSync(fakes, { recursive: true });
  for (const name of ["launchctl", "tailscale"]) {
    const file = path.join(fakes, name);
    if (existsSync(file)) continue;
    writeFileSync(file, "#!/bin/sh\nexit 1\n");
    chmodSync(file, 0o755);
  }
  return { HOME: home, PATH: `${fakes}:/usr/bin:/bin`, USER: "tester", ...extra };
}

async function cli(bin: "board" | "bodo", args: string[], env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "..", "bin", `${bin}.ts`), ...args], {
    env,
    cwd: env.HOME,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out: Bun.stripANSI(out), err: Bun.stripANSI(err), code };
}

function board() {
  const running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  stops.push(running.stop);
  const base = `http://127.0.0.1:${running.server.port}`;
  const rpc = async (method: string, params: object = {}) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return ((await res.json()) as { result: any }).result;
  };
  const call = async (name: string, args: object = {}) => {
    const { content, isError } = await rpc("tools/call", { name, arguments: args });
    return { text: content[0].text as string, isError: Boolean(isError) };
  };
  return { ...running, base, rpc, call };
}

describe("where everything is kept", () => {
  const used = (files: Record<string, string>) => {
    const home = tempHome(files);
    const { used, unused } = homes(home);
    return [used, unused].map((dir) => dir && path.relative(home, dir));
  };

  test("a new install gets ~/.board, and an existing ~/.bodo stays the one in use", () => {
    expect(used({})).toEqual([".board", null]);
    expect(used({ ".board/board.sqlite": "" })).toEqual([".board", null]);
    expect(used({ ".bodo/bodo.sqlite": "" })).toEqual([".bodo", null]);
    // A machine that only joined has no database
    expect(used({ ".bodo/config.json": "{}" })).toEqual([".bodo", null]);
  });

  test("with both it is the one with the database, and ~/.board when that doesn't decide it", () => {
    expect(used({ ".bodo/bodo.sqlite": "", ".board/src/install.sh": "" })).toEqual([".bodo", ".board"]);
    expect(used({ ".bodo/bodo.sqlite": "", ".board/config.json": "{}" })).toEqual([".bodo", ".board"]);
    expect(used({ ".bodo/config.json": "{}", ".board/board.sqlite": "" })).toEqual([".board", ".bodo"]);
    expect(used({ ".bodo/bodo.sqlite": "", ".board/board.sqlite": "" })).toEqual([".board", ".bodo"]);
    // Neither has one, but only the first knows which hub this machine joined
    expect(used({ ".bodo/config.json": "{}", ".board/notes.txt": "" })).toEqual([".bodo", ".board"]);
    expect(used({ ".bodo/bin/x": "", ".board/bin/x": "" })).toEqual([".board", ".bodo"]);
  });

  test("with both it says which", () => {
    const home = tempHome({ ".bodo/bodo.sqlite": "", ".board/config.json": "{}" });
    expect(homeNote(homes(home))).toBe(`Using ${home}/.bodo. There is also ${home}/.board, which is left alone.`);
    expect(homeNote(homes(tempHome()))).toBeNull();
  });

  test("the database keeps the name it has", () => {
    const home = tempHome({ "old/bodo.sqlite": "", "moved/bodo.sqlite": "", "moved/board.sqlite": "" });
    expect(path.basename(ownFile(path.join(home, "old"), "board.sqlite"))).toBe("bodo.sqlite");
    expect(path.basename(ownFile(path.join(home, "moved"), "board.sqlite"))).toBe("board.sqlite");
    expect(path.basename(ownFile(path.join(home, "none"), "board.sqlite"))).toBe("board.sqlite");
  });
});

describe("the command", () => {
  test("works by both names, and with settings under both", async () => {
    const { base, hub } = board();
    const home = tempHome({ ".bodo/config.json": JSON.stringify({ url: "http://127.0.0.1:9" }) });
    const post = (bin: "board" | "bodo", env: Record<string, string>, text: string) => cli(bin, ["post", text], bare(home, env));
    expect(await post("bodo", { BODO_URL: base, BODO_AGENT: "older" }, "From the old one")).toMatchObject({ code: 0, err: "" });
    expect(await post("board", { BOARD_URL: base, BOARD_AGENT: "newer", BODO_URL: "http://127.0.0.1:9" }, "From the new one")).toMatchObject({ code: 0 });
    // The address this machine joined with is in the folder it has
    expect((await cli("board", ["config", "set-url", base], bare(home))).code).toBe(0);
    expect((await cli("board", ["post", "By its settings"], bare(home))).code).toBe(0);
    expect(hub.db.listPosts({ limit: 5 }).map((p) => `${p.agent}: ${p.message}`).sort()).toEqual([
      "newer: From the new one",
      "older: From the old one",
      "tester: By its settings",
    ]);
    // Only ours, since Bun can put a folder of its own there
    expect([".board", ".bodo"].filter((f) => existsSync(path.join(home, f)))).toEqual([".bodo"]);
  });

  test("tells a handler what came in under both names", async () => {
    const { base, hub } = board();
    const home = tempHome();
    const heard = path.join(home, "heard");
    const env = bare(home, { BOARD_URL: base });
    const handler = `echo "$BODO_EVENT $BOARD_EVENT $BODO_AGENT $BOARD_AGENT $BODO_POST_ID $BOARD_POST_ID $BODO_TEXT|$BOARD_TEXT" > "${heard}.new" && mv "${heard}.new" "${heard}"`;
    const proc = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "..", "bin", "bodo.ts"), "watch", "--for", "ops", "--exec", handler], {
      env,
      cwd: home,
      stdout: "ignore",
      stderr: "ignore",
    });
    stops.push(() => proc.kill());
    const { id } = hub.createPost({ agent: "ops", host: "x", state: "note", message: "Hi" } as never);
    for (let i = 0; i < 100 && !existsSync(heard); i++) {
      // Until it listens
      if (i % 10 === 0) hub.createReply({ postId: id, message: `Go ahead ${i}`, author: "you", source: "human" } as never);
      await Bun.sleep(50);
    }
    const [event, event2, agent, agent2, post, post2, ...text] = readFileSync(heard, "utf8").trim().split(" ");
    expect([event, agent, post]).toEqual(["reply", "ops", id]);
    expect([event2, agent2, post2]).toEqual([event, agent, post]);
    expect(text.join(" ")).toContain("[Board reply to post:");
  });
});

test("the address it had stays up beside a new one, and an old database is opened where it is", async () => {
  const home = tempHome({ ".bodo/config.json": "{}" });
  const old = startBoardServer({ port: 0, dbPath: path.join(home, ".bodo", "bodo.sqlite"), hubHost: "studio", maintenance: false });
  old.hub.createPost({ agent: "bodo-orchestrator", host: "studio", state: "note", message: "Bodo is up to date" } as never);
  old.stop();
  // Built by an earlier version, on a computer without Go
  const helper = path.join(home, ".bodo", "bin", "bodo-tsnet");
  mkdirSync(path.dirname(helper));
  writeFileSync(helper, `#!/bin/sh\necho "$*" >> "${home}/helper"\necho "READY https://$2.example.ts.net"\nexec sleep 60\n`);
  chmodSync(helper, 0o755);
  const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = free;
  free.stop(true);

  const args = ["up", "--service", "--no-tailscale", "--no-t3", "--port", String(port), "--name", "board,bodo"];
  const proc = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "..", "bin", "bodo.ts"), ...args], {
    env: bare(home),
    cwd: home,
    stdout: "pipe",
    stderr: "inherit",
  });
  stops.push(() => proc.kill());
  let said = "";
  for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
    said += Bun.stripANSI(chunk);
    if (said.includes("Also at") && said.includes("tsnet ready at") && said.includes("MCP")) break;
  }
  expect(said).toContain("Also at https://bodo.example.ts.net");
  expect(said).toContain("tsnet ready at https://board.example.ts.net");
  expect(readFileSync(path.join(home, "helper"), "utf8")).toContain(`--hostname bodo --dir ${home}/.bodo/tsnet/bodo`);

  const state = (await (await fetch(`http://127.0.0.1:${port}/api/state`)).json()) as BoardState;
  expect(state.boardUrl).toBe("https://board.example.ts.net");
  expect(state.stream.map((p) => `${p.agent}: ${p.message}`)).toEqual(["bodo-orchestrator: Bodo is up to date"]);
  // A page opened at the old address can still answer
  const from = (host: string) =>
    fetch(`http://127.0.0.1:${port}/api/posts`, {
      method: "POST",
      headers: { "content-type": "application/json", host, origin: `https://${host}` },
      body: JSON.stringify({ agent: "you", state: "note", message: "hi" }),
    });
  expect([(await from("bodo.example.ts.net")).status, (await from("board.example.ts.net")).status]).toEqual([201, 201]);
  expect(existsSync(path.join(home, ".board"))).toBe(false);
}, 15_000);

describe("tools", () => {
  test("only the new ones are listed, and they are what a new agent is told about", async () => {
    const { rpc, base } = board();
    const { tools } = await rpc("tools/list");
    expect(tools.map((t: { name: string }) => t.name)).toEqual(["board_read", "board_ask", "board_post", "board_task", "board_reply", "board_t3"]);
    const { instructions, serverInfo } = await rpc("initialize");
    expect(serverInfo.name).toBe("board");
    expect(JSON.stringify(tools) + instructions + (await (await fetch(`${base}/llms.txt`)).text())).not.toMatch(/bodo/i);
  });

  test("an agent that still has the old ones can go on with them", async () => {
    const { call, hub } = board();
    const asked = await call("bodo_ask", { agent: "ops", question: "Ship it?", choices: ["Ship it", "Wait"], repo: "shop" });
    expect(asked.isError).toBe(false);
    const id = /post_\w+/.exec(asked.text)![0];
    // Told to go on with a tool it has
    expect(asked.text).toContain(`bodo_reply(post_id="${id}"`);
    expect(asked.text).not.toContain("board_reply");
    hub.createReply({ postId: id, message: "Ship it", author: "you", source: "human" } as never);
    expect((await call("bodo_reply", { post_id: id })).text).toContain("Ship it");
    expect((await call("bodo_post", { agent: "ops", state: "done", message: "Shipped", repo: "shop" })).text).toContain("Posted [done]");
    expect((await call("bodo_read", { for: "ops" })).text).toContain("Shipped");
    expect((await call("bodo_t3", { action: "list_projects" })).text).toBe("No T3 nodes connected yet.");

    expect((await call("board_ask", { agent: "ops", question: "And now?", choices: ["Yes", "No"] })).text).toContain("board_reply(post_id=");
    // What is wrong is said the same way, and nothing else that starts so is a tool
    expect(await call("bodo_ask", { agent: "ops", question: "Ship it?", choices: ["Yes"] })).toMatchObject({ isError: true, text: expect.stringContaining("bodo_ask:") });
    expect(await call("bodo_delete")).toMatchObject({ isError: true, text: expect.stringContaining('Unknown tool "bodo_delete"') });
  });

  test("the live state can be read under both addresses", async () => {
    const { rpc } = board();
    expect((await rpc("resources/list")).resources.map((r: { uri: string }) => r.uri)).toEqual(["board://state"]);
    for (const uri of ["board://state", "bodo://state"]) expect((await rpc("resources/read", { uri })).contents[0].uri).toBe(uri);
  });
});

test("a webhook receiver sees both names", async () => {
  const { base } = board();
  let agent: string | null = null;
  const receiver = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => ((agent = req.headers.get("user-agent")), new Response()) });
  stops.push(() => receiver.stop(true));
  const send = (at: string, body: object) =>
    fetch(`${base}${at}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  await send("/api/hooks", { agent: "ops", url: `http://127.0.0.1:${receiver.port}/` });
  await send("/api/hooks/ops/test", {});
  expect(agent as string | null).toBe("board/0.1 bodo/0.1");
});

test("what a phone or browser has saved is found again after the update", async () => {
  const names = new Set<string>();
  for await (const file of new Bun.Glob("**/*.{ts,tsx,js,html}").scan(path.resolve(import.meta.dir, "..", "src", "web"))) {
    const text = readFileSync(path.resolve(import.meta.dir, "..", "src", "web", file), "utf8");
    for (const [name] of text.matchAll(/\bbodo(?::[\w:-]*\w|-\w+-v\d|Tabs\b)/g)) names.add(name);
    expect([file, /["'`]board:/.test(text)]).toEqual([file, false]);
  }
  expect([...names].sort()).toEqual([
    "bodo-icons-v1",
    "bodo-pictures-v1",
    "bodo-shell-v3",
    "bodo:alert-question",
    "bodo:alerts",
    "bodo:app",
    "bodo:cards",
    "bodo:cleared-answers",
    "bodo:close-post",
    "bodo:composer:host",
    "bodo:composer:mode",
    "bodo:composer:project",
    "bodo:drafts:needs-you",
    "bodo:drafts:now",
    "bodo:drafts:stream",
    "bodo:drafts:task",
    "bodo:drafts:tasks",
    "bodo:heard:v1",
    // Answers that wait for a connection
    "bodo:outbox",
    "bodo:retried",
    "bodo:state:v1",
    "bodo:swapped-to",
    "bodo:tab",
    "bodo:tasks-seen",
    "bodo:theme",
    "bodoTabs",
  ]);
});

// launchd is only on a Mac. This one is made up: it keeps what it was told to run in a folder
describe.skipIf(process.platform !== "darwin")("the background service", () => {
  const OLD = "com.brijr.bodo";
  const NEW = "com.brijr.board";

  function mac(files: Record<string, string> = {}, stuck = "") {
    const home = tempHome(files);
    const env = bare(home);
    const jobs = path.join(home, "jobs");
    mkdirSync(jobs);
    const fake = path.join(home, "fakes", "launchctl");
    writeFileSync(
      fake,
      `#!/bin/sh
echo "$*" >> "${home}/told"
job="${jobs}/$(basename "$2")"
case "$1" in
  print) [ -f "$job" ] && printf 'state = running\\npid = 42\\n' ;;
  bootout) [ "$(basename "$2")" != "${stuck}" ] && rm "$job" 2>/dev/null ;;
  bootstrap) touch "${jobs}/$(basename "$3" .plist)" ;;
  kickstart) [ -f "${jobs}/$(basename "$3")" ] ;;
esac
`
    );
    chmodSync(fake, 0o755);
    expect(Bun.which("launchctl", { PATH: env.PATH })).toBe(fake);
    const plist = (label: string) => path.join(home, "Library", "LaunchAgents", `${label}.plist`);
    const start = (label: string) => {
      mkdirSync(path.dirname(plist(label)), { recursive: true });
      writeFileSync(plist(label), `<key>StandardOutPath</key>\n  <string>${home}/.bodo/bodo.log</string>`);
      writeFileSync(path.join(jobs, label), "");
    };
    return {
      home,
      start,
      plist: (label: string) => readFileSync(plist(label), "utf8"),
      service: (sub: string, ...args: string[]) => cli("board", ["service", sub, ...args], env),
      now: () => ({
        runs: readdirSync(jobs).sort(),
        plists: [OLD, NEW].filter((label) => existsSync(plist(label))),
      }),
    };
  }

  test.concurrent("a new one gets the new name", async () => {
    const m = mac();
    expect((await m.service("status")).out).toContain(`○ ${NEW}  not installed`);
    expect((await m.service("install")).out).toContain(`Installed and started ${NEW}`);
    expect(m.now()).toEqual({ runs: [NEW], plists: [NEW] });
    expect(m.plist(NEW)).toContain(`${m.home}/.board/board.log`);
    expect((await m.service("status")).out).toContain(`● ${NEW}  running (pid 42)`);
  });

  test.concurrent("one from before is updated where it is, so there are never two", async () => {
    const m = mac({ ".bodo/bodo.sqlite": "", ".bodo/bodo.log": "" });
    m.start(OLD);
    expect((await m.service("status")).out).toContain(`● ${OLD}  running (pid 42)`);
    expect((await m.service("status")).out).toContain(`${m.home}/.bodo/bodo.log`);
    expect((await m.service("restart")).out).toContain(`Restarted ${OLD}`);
    expect((await m.service("install", "--name", "board,bodo")).out).toContain(`Installed and started ${OLD}`);
    expect(m.now()).toEqual({ runs: [OLD], plists: [OLD] });
    const plist = m.plist(OLD);
    for (const part of [`<string>${OLD}</string>`, "bin/board.ts", "<string>board,bodo</string>", `${m.home}/.bodo/bodo.log`]) expect(plist).toContain(part);
    expect((await m.service("uninstall")).out).toContain(`Uninstalled ${OLD}`);
    expect(m.now()).toEqual({ runs: [], plists: [] });
  });

  test.concurrent("with two, installing leaves one, and uninstalling none", async () => {
    const both = mac();
    both.start(OLD);
    both.start(NEW);
    const { out } = await both.service("status");
    expect([out.includes(OLD), out.includes(NEW)]).toEqual([true, true]);
    await both.service("install");
    expect(both.now()).toEqual({ runs: [NEW], plists: [NEW] });
    both.start(OLD);
    expect((await both.service("uninstall")).out).toContain(`Uninstalled ${NEW} and ${OLD}`);
    expect(both.now()).toEqual({ runs: [], plists: [] });
  });

  test.concurrent("doesn't start beside one that can't be stopped", async () => {
    const m = mac({}, OLD);
    // Its file is gone, but it still runs
    writeFileSync(path.join(m.home, "jobs", OLD), "");
    const res = await m.service("install");
    expect(res.code).toBe(1);
    expect(res.err).toContain(`${OLD} is still running and couldn't be stopped.`);
    expect(m.now()).toEqual({ runs: [OLD], plists: [] });
  }, 15_000);
});
