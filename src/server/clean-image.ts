// Takes everything out of a picture that isn't needed to show it: where it was taken, with what, when,
// by whom, and any smaller picture inside. Only what is known to matter for its looks is kept, so
// nothing has to be recognized first. The pixels are never touched. ios/Shared/Clean.swift does the
// same byte for byte, and both are held to the files in tests/pictures.

import { crc32, inflateSync } from "node:zlib";

type Bytes = Uint8Array;

/** Colours that take more than this to explain are left to whoever shows the picture. */
const MOST_PROFILE = 1 << 20;
/** What is written anew takes at most this much more than it did: a PNG's profile, which was zipped, and the turn. */
const ROOM = MOST_PROFILE + 1024;

/**
 * The same picture with nothing else in it, or null when it is too damaged to tell what is what. One whose end
 * never arrived shows as far as it goes, and still does.
 */
export function cleanImage(b: Bytes): Uint8Array<ArrayBuffer> | null {
  try {
    const clean = cleaned(b);
    // Whatever somebody made up, little can't become a lot
    if (clean && clean.length <= b.length + ROOM) return clean;
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
  }
  return null;
}

function cleaned(b: Bytes): Uint8Array<ArrayBuffer> | null {
  if (b[0] === 0x89) return cleanPng(b);
  if (b[0] === 0xff) return cleanJpeg(b);
  if (text(b, 0, 3) === "GIF") return cleanGif(b);
  if (text(b, 8, 4) === "WEBP") return cleanWebp(b);
  return null;
}

const nothingToSee = () => new RangeError("cut off before anything shows");

// ------------------------------------------------------------------ PNG

const PNG_KEEPS = new Set(
  // Pixels, frames and see-through parts, then colours, then how large a dot is
  "IHDR PLTE IDAT IEND acTL fcTL fdAT tRNS bKGD gAMA cHRM sRGB sBIT cICP mDCV mDCv cLLI cLLi pHYs".split(" ")
);

const PNG_PIXELS = new Set(["IDAT", "fdAT", "IEND"]);
const PNG_END = "IEND\xae\x42\x60\x82";

function cleanPng(b: Bytes): Uint8Array<ArrayBuffer> {
  const out = [part(b, 0, 8)];
  let hasProfile = false;
  let turn: number | null = null;
  let turnAt = 0;
  let pixelsAt: number | null = null;
  /** What said which way is up. Exif is what counts, and of each only the first. */
  const asked = new Set<string>();
  for (let at = 8; at + 8 <= b.length; ) {
    const size = u32(b, at);
    const kind = text(b, at + 4, 4);
    const whole = b.subarray(at, at + size + 12);
    if (whole.length < size + 12) {
      // The rest never arrived. With an end in there, how long it says it is can't be right
      if (!PNG_PIXELS.has(kind) || Buffer.from(whole.buffer, whole.byteOffset, whole.length).includes(PNG_END, 8, "latin1")) break;
      if (kind === "IDAT") pixelsAt ??= out.length;
      out.push(whole);
      break;
    }
    const data = part(whole, 8, size);
    const words = WORDS.find((w) => (kind === "tEXt" || kind === "zTXt" || kind === "iTXt") && starts(data, w));
    if (PNG_KEEPS.has(kind)) {
      if (kind === "IDAT") pixelsAt ??= out.length;
      out.push(whole);
    } else if (kind === "iCCP" && !hasProfile) {
      hasProfile = true;
      const profile = cleanProfile(unzip(data.subarray(data.indexOf(0) + 2)));
      if (profile) out.push(pngChunk("iCCP", join([ascii("icc\0\0"), zip(profile)])));
    } else if (kind === "eXIf" && !asked.has(kind)) {
      asked.add(kind);
      [turn, turnAt] = [turnOf(data), out.length];
    } else if (words && !asked.has(words) && !asked.has("eXIf") && !turn) {
      asked.add(words);
      // Not everybody looks for it behind the pixels
      [turn, turnAt] = [turnInWords(kind, words, data.subarray(words.length)), pixelsAt ?? out.length];
    }
    at += size + 12;
    if (kind === "IEND") break;
  }
  if (pixelsAt === null) throw nothingToSee();
  if (turn) out.splice(turnAt, 0, pngChunk("eXIf", onlyTurn(turn)));
  return join(out);
}

/** Where programs wrote down which way is up before PNG had a place for it: Adobe's, and ImageMagick's. */
const [XMP, RAW_EXIF] = ["XML:com.adobe.xmp\0", "Raw profile type exif\0"];
const WORDS = [XMP, RAW_EXIF];

function turnInWords(kind: string, name: string, data: Bytes): number | null {
  if (name === XMP) {
    if (kind !== "iTXt") return null;
    // Whether it is zipped and how, a language, and its name in that
    const language = data.indexOf(0, 2);
    const its = language < 0 ? -1 : data.indexOf(0, language + 1);
    if (its < 0) return null;
    const words = data.subarray(its + 1);
    const turn = /tiff:Orientation(?:="|='|>)([2-8])/.exec(latin1(data[0] === 1 ? unzip(words) : words));
    return turn && Number(turn[1]);
  }
  if (kind === "iTXt") return null;
  const words = latin1(kind === "zTXt" ? unzip(data.subarray(1)) : data);
  // What it is and how long, then Exif, two letters for each byte
  const head = /^\s*exif\s+\d+/.exec(words)?.[0].length ?? words.length;
  const exif = new Uint8Array(Buffer.from(words.slice(head).replace(/\s/g, ""), "hex"));
  return turnOf(starts(exif, "Exif\0") ? exif.subarray(6) : exif);
}

function pngChunk(kind: string, data: Bytes): Bytes {
  const named = join([ascii(kind), data]);
  return join([be32(data.length), named, be32(crc32(named))]);
}

// ------------------------------------------------------------------ JPEG

function cleanJpeg(b: Bytes): Uint8Array<ArrayBuffer> {
  let jfif: Bytes | null = null;
  let turn: number | null = null;
  const profile: Bytes[] = [];
  let profileAt = 0;
  const rest: Bytes[] = [];
  let shows = false;
  let at = 2;
  while (at + 1 < b.length) {
    const marker = b[at + 1]!;
    // Bytes that belong to nothing, which every program skips
    if (b[at] !== 0xff || marker === 0xff) {
      at++;
      continue;
    }
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9) {
      // What comes after the end is more pictures, or a film
      rest.push(part(b, at, 2));
      break;
    }
    const size = at + 4 > b.length ? 0 : u16(b, at + 2);
    // The rest never arrived, or nobody can tell what it is
    if (size < 2 || at + size + 2 > b.length) break;
    const data = part(b, at + 4, size - 2);
    const whole = part(b, at, size + 2);
    at += size + 2;
    if (marker === 0xda) {
      shows = true;
      const end = endOfScan(b, at);
      rest.push(whole, part(b, at, end - at));
      at = end;
    } else if ((marker >= 0xc0 && marker <= 0xcf) || (marker >= 0xdb && marker <= 0xdf)) {
      rest.push(whole);
    } else if (marker === 0xe0 && starts(data, "JFIF\0") && data.length >= 12) {
      // Up to the size of its small picture, which is then none
      jfif ??= join([Uint8Array.of(0xff, 0xe0, 0, 16), part(data, 0, 12), Uint8Array.of(0, 0)]);
    } else if (marker === 0xe1 && starts(data, "Exif\0")) {
      turn ??= turnOf(data.subarray(6));
    } else if (marker === 0xe2 && starts(data, "ICC_PROFILE\0") && data.length >= 14) {
      if (profile.length === 0) profileAt = rest.length;
      profile[data[12]!] = data.subarray(14);
    } else if (marker === 0xee && starts(data, "Adobe") && data.length >= 12) {
      // Says how its colours are written down
      rest.push(join([Uint8Array.of(0xff, 0xee, 0, 14), part(data, 0, 12)]));
    }
  }
  if (!shows) throw nothingToSee();
  const colours = cleanProfile(join(profile.filter(Boolean)));
  if (colours) rest.splice(profileAt, 0, ...profileSegments(colours));
  const head = [part(b, 0, 2)];
  if (jfif) head.push(jfif);
  if (turn) head.push(segment(0xe1, join([ascii("Exif\0\0"), onlyTurn(turn)])));
  return join([...head, ...rest]);
}

/**
 * Where the pixels that start at `at` stop: at the next marker that begins something else. There can be any
 * number of ff before a marker, also before one that is part of the pixels, and one that means nothing ends nothing.
 */
function endOfScan(b: Bytes, at: number): number {
  for (;;) {
    at = b.indexOf(0xff, at);
    if (at < 0 || at + 1 >= b.length) return b.length;
    const next = b[at + 1]!;
    if (next >= 0xc0 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) return at;
    at += next === 0xff ? 1 : 2;
  }
}

const segment = (marker: number, data: Bytes): Bytes => join([Uint8Array.of(0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 0xff), data]);

function profileSegments(profile: Bytes): Bytes[] {
  const most = 65_519;
  const count = Math.ceil(profile.length / most);
  return Array.from({ length: count }, (_, i) =>
    segment(0xe2, join([ascii("ICC_PROFILE\0"), Uint8Array.of(i + 1, count), profile.subarray(i * most, (i + 1) * most)]))
  );
}

// ------------------------------------------------------------------ GIF

function cleanGif(b: Bytes): Uint8Array<ArrayBuffer> {
  const colours = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  let at = 13 + colours(byte(b, 10));
  const out = [part(b, 0, at)];
  /** How the next frame is shown. */
  let control: Bytes | null = null;
  let shows = false;
  while (at < b.length) {
    const kind = b[at];
    if (kind === 0x3b) {
      out.push(part(b, at, 1));
      break;
    }
    if (kind === 0x2c) {
      // Where it stops, or all there is when the rest never arrived
      const pixels = at + 9 < b.length ? at + 10 + colours(b[at + 9]!) + 1 : b.length;
      const end = endOfBlocks(b, pixels) ?? b.length;
      if (pixels < b.length) {
        if (control) out.push(control);
        out.push(part(b, at, end - at));
        shows = true;
      }
      control = null;
      at = end;
    } else if (kind === 0x21) {
      const end = endOfBlocks(b, at + 2);
      if (end === null) break;
      const label = byte(b, at + 1);
      const first = part(b, at + 3, byte(b, at + 2));
      const next = at + 3 + first.length;
      if (label === 0xf9 && first.length === 4) control = join([part(b, at, 7), Uint8Array.of(0)]);
      // Words to show belong to the control before them
      if (label === 0x01) control = null;
      if (label === 0xff && (starts(first, "NETSCAPE2.0") || starts(first, "ANIMEXTS1.0")) && b[next] === 3 && b[next + 1] === 1) {
        // How often it plays
        out.push(join([part(b, at, next + 4 - at), Uint8Array.of(0)]));
      }
      at = end;
    } else {
      // Nobody reads on from here
      out.push(Uint8Array.of(0x3b));
      break;
    }
  }
  if (!shows) throw nothingToSee();
  return join(out);
}

/** Null when the last of them never arrived. */
function endOfBlocks(b: Bytes, at: number): number | null {
  while (at < b.length && b[at] !== 0) at += 1 + b[at]!;
  return at < b.length ? at + 1 : null;
}

// ------------------------------------------------------------------ WebP

function cleanWebp(b: Bytes): Uint8Array<ArrayBuffer> {
  const says = 8 + le32(b, 4);
  const out: Bytes[] = [];
  let head: Bytes | null = null;
  let has = 0;
  let shows = false;
  /** How much of the last one never arrived. */
  let missing = 0;
  for (const { kind, data, size } of webpChunks(b, 12, says)) {
    if (data.length < size) {
      if (!WEBP_PIXELS.has(kind)) break;
      // It says how long it would have been, or nobody shows what there is
      out.push(webpChunk(kind, data, size));
      missing = size + (size & 1) - data.length;
      shows = true;
      break;
    }
    if (kind === "VP8X" && out.length === 0) {
      head = part(data, 0, 10).slice();
      out.push(webpChunk(kind, head));
    } else if (kind === "ICCP") {
      const profile = has & 0x20 ? null : cleanProfile(data);
      if (profile) {
        has |= 0x20;
        out.push(webpChunk(kind, profile));
      }
    } else if (kind === "EXIF") {
      const turn = has & 0x08 ? null : turnOf(starts(data, "Exif\0") ? data.subarray(6) : data);
      if (turn) {
        has |= 0x08;
        out.push(webpChunk(kind, onlyTurn(turn)));
      }
    } else if (kind === "ANMF") {
      const frame = webpChunks(data, 16, data.length).filter((c) => WEBP_PIXELS.has(c.kind));
      out.push(webpChunk(kind, join([part(data, 0, 16), ...frame.map((c) => webpChunk(c.kind, c.data))])));
      shows = true;
    } else if (kind === "ANIM" || WEBP_PIXELS.has(kind)) {
      out.push(webpChunk(kind, data));
      shows ||= kind !== "ANIM";
    }
  }
  if (!shows) throw nothingToSee();
  if (head) {
    // Whether it moves or can be seen through stays. What else there is may have gone
    head.set([(head[0]! & 0x12) | has, 0, 0, 0]);
    out[0] = webpChunk("VP8X", head);
  }
  const body = join([ascii("WEBP"), ...out]);
  return join([ascii("RIFF"), be32(body.length + missing).reverse(), body]);
}

const WEBP_PIXELS = new Set(["ALPH", "VP8 ", "VP8L"]);

/** Those up to `end`. The last one has less than its `size` when the rest of the file never arrived. */
function webpChunks(b: Bytes, at: number, end: number): Array<{ kind: string; data: Bytes; size: number }> {
  const chunks = [];
  while (at + 8 <= Math.min(end, b.length)) {
    const size = le32(b, at + 4);
    // Nobody reads on from here
    if (at + 8 + size > end) break;
    chunks.push({ kind: text(b, at, 4), data: b.subarray(at + 8, at + 8 + size), size });
    at += 8 + size + (size & 1);
  }
  return chunks;
}

const webpChunk = (kind: string, data: Bytes, size = data.length): Bytes =>
  join([ascii(kind), be32(size).reverse(), data, new Uint8Array(size === data.length ? size & 1 : 0)]);

// ------------------------------------------------------------------ Which way is up

/** The turn that Exif asks for, from 2 to 8, or null when the picture is the right way up as it is. */
function turnOf(tiff: Bytes): number | null {
  const little = text(tiff, 0, 4) === "II*\0";
  if (!little && text(tiff, 0, 4) !== "MM\0*") return null;
  const v = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  try {
    const at = v.getUint32(4, little);
    const count = v.getUint16(at, little);
    for (let i = 0; i < count; i++) {
      const entry = at + 2 + i * 12;
      if (v.getUint16(entry, little) !== 0x0112) continue;
      const turn = v.getUint16(entry + 8, little);
      return turn >= 2 && turn <= 8 ? turn : null;
    }
  } catch (err) {
    // Too broken for anybody to turn it by
    if (!(err instanceof RangeError)) throw err;
  }
  return null;
}

/** Exif that says this and nothing else. */
const onlyTurn = (turn: number): Bytes => Uint8Array.of(0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0);

// ------------------------------------------------------------------ Colours

const PROFILE_KEEPS = new Set(
  ("A2B0 A2B1 A2B2 A2B3 B2A0 B2A1 B2A2 B2A3 D2B0 D2B1 D2B2 D2B3 B2D0 B2D1 B2D2 B2D3 " +
    "rXYZ gXYZ bXYZ rTRC gTRC bTRC kTRC aarg aagg aabg wtpt bkpt chad gamt lumi cicp").split(" ")
);

/**
 * What the numbers in the picture mean as colours, without the rest: a screenshot from a Mac carries the
 * serial number of its screen in here. Null for one that can't be read, which no program uses, and for one
 * that says something twice or would come out larger, which no program makes.
 */
function cleanProfile(b: Bytes): Bytes | null {
  if (b.length < 132 || text(b, 36, 4) !== "acsp") return null;
  const head = b.slice(0, 128);
  // Who made it, when, for which device and with what
  for (const [from, to] of [[4, 8], [24, 36], [40, 44], [48, 56], [80, 128]] as const) head.fill(0, from, to);
  const count = u32(b, 128);
  if (count > 200 || b.length < 132 + count * 12) return null;
  const tags: Array<{ kind: string; at: number; size: number }> = [];
  for (let i = 0; i < count; i++) {
    const entry = 132 + i * 12;
    const tag = { kind: text(b, entry, 4), at: u32(b, entry + 4), size: u32(b, entry + 8) };
    if (!PROFILE_KEEPS.has(tag.kind)) continue;
    if (tag.at + tag.size > b.length || tags.some(({ kind }) => kind === tag.kind)) return null;
    tags.push(tag);
  }
  let at = 132 + tags.length * 12;
  const table: Bytes[] = [];
  const data: Bytes[] = [];
  // Red, green and blue often share one curve. The same bytes in any other way were made to grow
  const placed = new Map<string, number>();
  let left = b.length - at;
  for (const tag of tags) {
    const from = `${tag.at} ${tag.size}`;
    if (!placed.has(from)) {
      left -= tag.size;
      if (left < 0) return null;
      placed.set(from, at);
      data.push(part(b, tag.at, tag.size), new Uint8Array(-tag.size & 3));
      at += tag.size + (-tag.size & 3);
    }
    table.push(ascii(tag.kind), be32(placed.get(from)!), be32(tag.size));
  }
  head.set(be32(at));
  return join([head, be32(tags.length), ...table, ...data]);
}

function unzip(b: Bytes): Bytes {
  try {
    return inflateSync(b, { maxOutputLength: MOST_PROFILE });
  } catch {
    return new Uint8Array();
  }
}

/** Put in a PNG's kind of zip without making it smaller, so that it comes out the same everywhere. */
function zip(b: Bytes): Bytes {
  const most = 65_535;
  const out: Bytes[] = [Uint8Array.of(0x78, 0x01)];
  for (let at = 0; at < b.length; at += most) {
    const block = b.subarray(at, at + most);
    const last = at + most >= b.length ? 1 : 0;
    out.push(Uint8Array.of(last, block.length & 0xff, block.length >> 8, ~block.length & 0xff, (~block.length >> 8) & 0xff), block);
  }
  let [one, two] = [1, 0];
  for (const n of b) {
    one = (one + n) % 65_521;
    two = (two + one) % 65_521;
  }
  out.push(be32(two * 65_536 + one));
  return join(out);
}

// ------------------------------------------------------------------ Bytes

/** Exactly these, or it is damaged. */
function part(b: Bytes, at: number, size: number): Bytes {
  if (at + size > b.length) throw new RangeError("cut off");
  return b.subarray(at, at + size);
}

function byte(b: Bytes, at: number): number {
  if (at >= b.length) throw new RangeError("cut off");
  return b[at]!;
}

const u16 = (b: Bytes, at: number): number => (byte(b, at) << 8) | byte(b, at + 1);
const u32 = (b: Bytes, at: number): number => u16(b, at) * 65_536 + u16(b, at + 2);
const le32 = (b: Bytes, at: number): number => u32(part(b, at, 4).slice().reverse(), 0);
const be32 = (n: number): Bytes => Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
const text = (b: Bytes, at: number, size: number): string => String.fromCharCode(...b.subarray(at, at + size));
const latin1 = (b: Bytes): string => Buffer.from(b.buffer, b.byteOffset, b.length).toString("latin1");
const ascii = (s: string): Bytes => Uint8Array.from(s, (c) => c.charCodeAt(0));
const starts = (b: Bytes, s: string): boolean => text(b, 0, s.length) === s;

function join(parts: Bytes[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
