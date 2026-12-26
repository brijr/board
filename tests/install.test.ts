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
