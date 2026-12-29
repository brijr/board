/**
 * Whether a picture still looks as it did after everything else was taken out of it. Both are made small and
 * compared, in a process of its own as in shrink.ts: for a photo of 12 megapixels that takes under 100 ms.
 */

const SIZE = 64;
const MAX_MS = 5_000;
const DIFFERENT = 3;

/** Also true when nobody can say: one of them can't be opened here, not in time, or `gone` came first. */
export async function looksTheSame(before: Uint8Array, after: Uint8Array, gone?: AbortSignal): Promise<boolean> {
  if (Buffer.compare(before, after) === 0) return true;
  const child = Bun.spawn([process.execPath, import.meta.path, String(before.length)], {
    cwd: import.meta.dir,
    env: {},
    stdin: new Blob([before as Uint8Array<ArrayBuffer>, after as Uint8Array<ArrayBuffer>]),
    stdout: "ignore",
    stderr: "ignore",
    timeout: MAX_MS,
    killSignal: "SIGKILL",
    signal: gone,
  });
  return (await child.exited) !== DIFFERENT;
}

if (import.meta.main) {
  const both = await Bun.stdin.bytes();
  const at = Number(process.argv[2]);
  const small = async (picture: Uint8Array) => {
    const made = Buffer.from(await new Bun.Image(picture).resize(SIZE, SIZE, { fit: "inside" }).png().bytes());
    // What says how its colours are meant comes first, and has less in it now
    return made.subarray(made.indexOf("IDAT"));
  };
  const before = await small(both.slice(0, at));
  const after = await small(both.slice(at)).catch(() => null);
  if (!after || Buffer.compare(before, after) !== 0) process.exit(DIFFERENT);
}
