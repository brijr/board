import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs install.sh against a small repository in a folder, with a Bun that only says what it was asked

const script = path.resolve(import.meta.dir, "..", "install.sh");
const root = mkdtempSync(path.join(os.tmpdir(), "board-install-"));
const source = path.join(root, "source");
const tools = path.join(root, "tools");

function write(file: string, text: string, mode = 0o644) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  chmodSync(file, mode);
}

function git(...args: string[]) {
  const done = Bun.spawnSync(["git", "-C", source, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  if (done.exitCode) throw new Error(done.stderr.toString());
}

beforeAll(() => {
  write(path.join(source, "version"), "new\n");
  write(path.join(source, "bin", "board.ts"), "");
  write(path.join(source, "bin", "bodo.ts"), "");
  git("init", "--quiet", "--initial-branch=main");
  git("add", "-A");
  git("commit", "--quiet", "-m", "new");
  write(path.join(tools, "bun"), '#!/bin/sh\necho "bun $*"\n', 0o755);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function person(name: string) {
  const home = path.join(root, name);
  const bin = path.join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const PATH = (first: string[] = []) => [...first, bin, tools, "/usr/bin", "/bin"].join(":");
  return {
    home,
    bin,
    install(env: Record<string, string> = {}, first: string[] = []) {
      const done = Bun.spawnSync(["sh", script], {
        env: { HOME: home, PATH: PATH(first), TMPDIR: root, BOARD_SOURCE_URL: `file://${source}`, ...env },
      });
      return { ok: done.exitCode === 0, said: done.stdout.toString() + done.stderr.toString() };
    },
    run(command: string, ...args: string[]) {
      return Bun.spawnSync([path.join(bin, command), ...args], { env: { HOME: home, PATH: PATH() } }).stdout.toString().trim();
    },
    has: (file: string) => existsSync(path.join(home, file)),
  };
}

/** What install.sh wrote before the new name. */
const firstShim = (home: string) => `#!/bin/sh\nexec bun run "${home}/.bodo/src/bin/bodo.ts" "$@"\n`;

test("a new install goes in ~/.board and has both commands", () => {
  const me = person("new");
  const { ok, said } = me.install();
  expect([ok, said]).toEqual([true, expect.stringContaining("Board installed")]);
  expect(said).toContain("board up");
  expect(said).not.toContain("Bodo");
  expect([me.has(".board/src/version"), me.has(".bodo")]).toEqual([true, false]);
  expect(me.run("board", "up", "two words")).toBe(`bun run ${me.home}/.board/src/bin/board.ts up two words`);
  expect(me.run("bodo", "watch")).toBe(`bun run ${me.home}/.board/src/bin/board.ts watch`);
  // And again, to update it
  expect(me.install().said).toContain("Updating Board");
  expect(readdirSync(me.bin).sort()).toEqual(["board", "bodo"]);
});

test("an install from before the new name is updated where it is, and keeps its data", () => {
  const me = person("before");
  Bun.spawnSync(["git", "clone", "--quiet", `file://${source}`, path.join(me.home, ".bodo", "src")]);
  write(path.join(me.home, ".bodo", "src", "version"), "old\n");
  write(path.join(me.home, ".bodo", "bodo.sqlite"), "posts");
  write(path.join(me.bin, "bodo"), firstShim(me.home), 0o755);
  const { ok, said } = me.install();
  expect([ok, said]).toEqual([true, expect.stringContaining("Updating Board in")]);
  expect(said).toContain("Everything stays in ~/.bodo");
  expect(readFileSync(path.join(me.home, ".bodo", "src", "version"), "utf8")).toBe("new\n");
  expect(readFileSync(path.join(me.home, ".bodo", "bodo.sqlite"), "utf8")).toBe("posts");
  expect(me.has(".board")).toBe(false);
  for (const name of ["board", "bodo"]) expect(me.run(name, "up")).toBe(`bun run ${me.home}/.bodo/src/bin/board.ts up`);
});

test("with both folders it goes where the posts are", () => {
  const me = person("both");
  write(path.join(me.home, ".bodo", "bodo.sqlite"), "posts");
  mkdirSync(path.join(me.home, ".board"));
  me.install();
  expect([me.has(".bodo/src/version"), me.has(".board/src")]).toEqual([true, false]);
  write(path.join(me.home, ".board", "board.sqlite"), "posts");
  me.install();
  expect(me.has(".board/src/version")).toBe(true);
});

test("somebody else's board command is left alone, wherever it is on the PATH", () => {
  const me = person("taken");
  const theirs = path.join(me.home, "theirs", "board");
  write(theirs, "#!/bin/sh\necho theirs\n", 0o755);
  const { ok, said } = me.install({}, [path.dirname(theirs)]);
  expect([ok, said]).toEqual([true, expect.stringContaining(`\`board\` is another program here (${theirs}), so it is left alone.`)]);
  expect(said).toContain("bodo up");
  expect(said).not.toContain("board up");
  expect(readdirSync(me.bin)).toEqual(["bodo"]);
  expect(me.run("bodo", "up")).toContain("/bin/board.ts up");

  // In the very folder where it would go
  const other = person("taken-too");
  write(path.join(other.bin, "board"), "#!/bin/sh\necho theirs\n", 0o755);
  expect(other.install().said).toContain("is another program here");
  expect(other.run("board")).toBe("theirs");
});

test("a command that `bun link` made is replaced, and not the file it leads to", () => {
  const me = person("linked");
  const file = path.join(me.home, "code", "bodo", "bin", "bodo.ts");
  write(file, "their own copy\n", 0o755);
  symlinkSync(file, path.join(me.bin, "bodo"));
  expect(me.install().ok).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("their own copy\n");
  expect(lstatSync(path.join(me.bin, "bodo")).isSymbolicLink()).toBe(false);
});

test("settings with the first name still count, and the new ones come first", () => {
  const me = person("settings");
  const old = { BODO_BIN_DIR: path.join(me.home, "b"), BODO_INSTALL_DIR: path.join(me.home, "i") };
  expect(me.install(old).ok).toBe(true);
  expect([me.has("b/board"), me.has("i/version")]).toEqual([true, true]);
  expect(me.install({ ...old, BOARD_BIN_DIR: path.join(me.home, "n") }).ok).toBe(true);
  expect(me.has("n/board")).toBe(true);
});

test("piped `sh -s up` runs the installed board by full path even when not on PATH, and updates shell profile", () => {
  const home = path.join(root, "one-line");
  mkdirSync(home, { recursive: true });
  // Neither ~/.local/bin nor ~/.bun/bin is on PATH here
  const done = Bun.spawnSync(["sh", "-s", "--", "up", "--port", "4567"], {
    stdin: readFileSync(script),
    env: {
      HOME: home,
      SHELL: "/bin/zsh",
      PATH: [tools, "/usr/bin", "/bin"].join(":"),
      TMPDIR: root,
      BOARD_SOURCE_URL: `file://${source}`,
    },
  });
  const said = done.stdout.toString() + done.stderr.toString();
  expect(done.exitCode).toBe(0);
  expect(said).toContain("Board installed");
  // Ran the newly installed `board` directly with its arguments
  expect(said).toContain(`bun run ${home}/.board/src/bin/board.ts up --port 4567`);
  expect(said).not.toContain("Next steps:");
  // Printed one plain line for this shell and wrote ~/.zshrc for new terminals
  expect(said).toContain(`export PATH="${home}/.local/bin:$PATH"`);
  expect(said).toContain("new terminal windows already have it");
  expect(readFileSync(path.join(home, ".zshrc"), "utf8")).toContain(`export PATH="${home}/.local/bin:$PATH"`);

  // Second run updates in place, does not duplicate the profile line, and runs `board up` again
  const again = Bun.spawnSync(["sh", "-s", "up"], {
    stdin: readFileSync(script),
    env: {
      HOME: home,
      SHELL: "/bin/zsh",
      PATH: [tools, "/usr/bin", "/bin"].join(":"),
      TMPDIR: root,
      BOARD_SOURCE_URL: `file://${source}`,
    },
  });
  const saidAgain = again.stdout.toString() + again.stderr.toString();
  expect(again.exitCode).toBe(0);
  expect(saidAgain).toContain("Updating Board");
  expect(saidAgain).toContain(`bun run ${home}/.board/src/bin/board.ts up`);
  const zshrc = readFileSync(path.join(home, ".zshrc"), "utf8");
  expect(zshrc.match(/\.local\/bin/g)?.length).toBe(1);
});

test("unknown argument to install.sh fails clearly", () => {
  const me = person("bad-arg");
  const done = Bun.spawnSync(["sh", script, "down"], {
    env: { HOME: me.home, PATH: [me.bin, tools, "/usr/bin", "/bin"].join(":"), TMPDIR: root, BOARD_SOURCE_URL: `file://${source}` },
  });
  expect(done.exitCode).toBe(1);
  expect(done.stderr.toString()).toContain("sh -s up");
});

test("when Bun already added BUN_INSTALL/bin to the profile, install.sh does not duplicate it", () => {
  const home = path.join(root, "bun-profile");
  const bunBin = path.join(home, ".bun", "bin");
  mkdirSync(bunBin, { recursive: true });
  write(path.join(bunBin, "bun"), '#!/bin/sh\necho "bun $*"\n', 0o755);
  write(path.join(home, ".bashrc"), 'export BUN_INSTALL="$HOME/.bun"\nexport PATH="$BUN_INSTALL/bin:$PATH"\n');
  const done = Bun.spawnSync(["sh", "-s", "up"], {
    stdin: readFileSync(script),
    env: {
      HOME: home,
      SHELL: "/bin/bash",
      PATH: "/usr/bin:/bin",
      TMPDIR: root,
      BOARD_SOURCE_URL: `file://${source}`,
    },
  });
  const said = done.stdout.toString() + done.stderr.toString();
  expect(done.exitCode).toBe(0);
  expect(said).toContain(`export PATH="${bunBin}:$PATH"`);
  expect(said).toContain("new terminal windows already have it");
  // Did not append a duplicate # Board block on Linux bash
  if (process.platform === "linux") {
    expect(readFileSync(path.join(home, ".bashrc"), "utf8")).not.toContain("# Board");
  }
});

test("piped `sh -s up` in a terminal reconnects stdin to /dev/tty so interactive prompts work", () => {
  if (!Bun.which("python3")) return;
  const home = path.join(root, "tty-up");
  const ttyTools = path.join(root, "tty-tools");
  mkdirSync(home, { recursive: true });
  // Fake bun that answers `up` by checking whether stdin is a TTY and reading one line from it
  write(
    path.join(ttyTools, "bun"),
    '#!/bin/sh\nif [ "$3" = "up" ]; then\n  if [ -t 0 ]; then\n    read -r ans\n    echo "tty=yes ans=$ans"\n  else\n    echo "tty=no"\n  fi\nelse\n  echo "bun $*"\nfi\n',
    0o755
  );
  const py = `
import fcntl, os, pty, select, subprocess, termios, time
master, slave = pty.openpty()
def setup_ctty():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
cmd = f'cat "{os.environ["SCRIPT"]}" | sh -s up'
p = subprocess.Popen(
    ["/bin/sh", "-c", cmd],
    stdin=slave, stdout=slave, stderr=slave,
    close_fds=True, preexec_fn=setup_ctty,
)
os.close(slave)
out = bytearray()
sent = False
deadline = time.time() + 10
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            break
        if not chunk:
            break
        out.extend(chunk)
        if not sent and b"Board installed" in out:
            os.write(master, b"y\\n")
            sent = True
    if p.poll() is not None and not r:
        break
p.wait(timeout=5)
os.close(master)
print(out.decode("utf-8", "replace"))
raise SystemExit(p.returncode)
`;
  const done = Bun.spawnSync(["python3", "-c", py], {
    env: {
      HOME: home,
      SHELL: "/bin/zsh",
      PATH: [ttyTools, "/usr/bin", "/bin"].join(":"),
      TMPDIR: root,
      BOARD_SOURCE_URL: `file://${source}`,
      SCRIPT: script,
    },
  });
  const said = done.stdout.toString() + done.stderr.toString();
  expect(done.exitCode).toBe(0);
  expect(said).toContain("tty=yes ans=y");
});

test("real bun run build:web works when node is on PATH and bun is not, and the PATH note still shows", () => {
  const realSource = path.join(root, "real-source");
  write(
    path.join(realSource, "package.json"),
    JSON.stringify({ name: "board-test", scripts: { "build:web": "bun run scripts/build-web.ts" } })
  );
  write(path.join(realSource, "scripts", "build-web.ts"), 'console.log("built web ok");\n');
  write(
    path.join(realSource, "bin", "board.ts"),
    'const p = Bun.spawnSync(["sh", "-c", "command -v bun"]); console.log("board-ran bun=" + p.stdout.toString().trim());\n'
  );
  for (const args of [
    ["init", "--quiet", "--initial-branch=main"],
    ["add", "-A"],
    ["commit", "--quiet", "-m", "init"],
  ]) {
    const r = Bun.spawnSync(["git", "-C", realSource, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    if (r.exitCode) throw new Error(r.stderr.toString());
  }

  const home = path.join(root, "with-node-no-bun");
  const bunDir = path.join(home, ".bun", "bin");
  const nodeDir = path.join(root, "node-only");
  mkdirSync(bunDir, { recursive: true });
  symlinkSync(process.execPath, path.join(bunDir, "bun"));
  write(path.join(nodeDir, "node"), "#!/bin/sh\necho v22.0.0\n", 0o755);

  const env = {
    HOME: home,
    SHELL: "/bin/zsh",
    PATH: [nodeDir, "/usr/bin", "/bin"].join(":"),
    TMPDIR: root,
    BOARD_SOURCE_URL: `file://${realSource}`,
  };
  const done = Bun.spawnSync(["sh", "-s", "up"], { stdin: readFileSync(script), env });
  const said = done.stdout.toString() + done.stderr.toString();
  expect(done.exitCode, said).toBe(0);
  expect(said).toContain("built web ok");
  expect(said).toContain(`board-ran bun=${path.join(bunDir, "bun")}`);
  // Original PATH did not have ~/.bun/bin, so the note must still be printed
  expect(said).toContain(`export PATH="${bunDir}:$PATH"`);
  expect(said).toContain("new terminal windows already have it");

  // Running the installed `board` shim later without bun on PATH still exposes bun to child scripts
  const later = Bun.spawnSync([path.join(bunDir, "board")], { env });
  expect(later.exitCode).toBe(0);
  expect(later.stdout.toString().trim()).toBe(`board-ran bun=${path.join(bunDir, "bun")}`);
});
