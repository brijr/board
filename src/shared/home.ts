import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The app was called Bodo at first. What a computer already has under that name keeps working, and is
// used where it is: never moved, copied or deleted

/** A setting from the environment, such as `BOARD_URL` for "URL". `BODO_URL` still counts too. */
export function setting(name: string): string | undefined {
  return process.env[`BOARD_${name}`] || process.env[`BODO_${name}`] || undefined;
}

/** A file of ours in `dir`, given as `board.sqlite`. One that is there as `bodo.sqlite` stays the one in use. */
export function ownFile(dir: string, name: string): string {
  const file = path.join(dir, name);
  const first = path.join(dir, name.replace(/^board/, "bodo"));
  return !existsSync(file) && existsSync(first) ? first : file;
}

/** How much of ours a folder holds: a database, or only settings, or neither. */
function holds(dir: string): number {
  return existsSync(ownFile(dir, "board.sqlite")) ? 2 : existsSync(path.join(dir, "config.json")) ? 1 : 0;
}

/** Where everything is kept, and the other folder when there are two. install.sh goes by the same rule. */
export function homes(userHome = os.homedir()): { used: string; unused: string | null } {
  const set = setting("HOME");
  if (set) return { used: set, unused: null };
  const now = path.join(userHome, ".board");
  const first = path.join(userHome, ".bodo");
  if (!existsSync(first)) return { used: now, unused: null };
  if (!existsSync(now)) return { used: first, unused: null };
  return holds(first) > holds(now) ? { used: first, unused: now } : { used: now, unused: first };
}

export function boardHomeDir(): string {
  return homes().used;
}

/** Said when there are two folders, so nobody has to wonder where their posts are. */
export function homeNote({ used, unused } = homes()): string | null {
  return unused && `Using ${used}. There is also ${unused}, which is left alone.`;
}
