/**
 * Makes a picture small in a process of its own. Somebody else made it, and one that takes forever or breaks
 * what reads it takes only that process along.
 */

/** Real pictures take well under a second. */
const MAX_MS = 5_000;

export interface Smaller {
  /** The most it may be, either way. */
  width: number;
  as: "png" | "webp";
  maxMs?: number;
}

/** Null when it can't be read, or not in time. */
export async function shrink(picture: Uint8Array, { width, as, maxMs = MAX_MS }: Smaller): Promise<Uint8Array | null> {
  const child = Bun.spawn([process.execPath, import.meta.path, String(width), as], {
    cwd: import.meta.dir,
    env: {},
    stdin: picture as Uint8Array<ArrayBuffer>,
    stdout: "pipe",
    stderr: "ignore",
    timeout: maxMs,
    killSignal: "SIGKILL",
  });
  const small = await new Response(child.stdout).bytes();
  return (await child.exited) === 0 && small.length > 0 ? small : null;
}

if (import.meta.main) {
  const [width, as] = [Number(process.argv[2]), process.argv[3]];
  const picture = new Bun.Image(await Bun.stdin.bytes()).resize(width, width, { fit: "inside", withoutEnlargement: true });
  await Bun.write(Bun.stdout, await (as === "png" ? picture.png() : picture.webp({ quality: 78 })).bytes());
}
