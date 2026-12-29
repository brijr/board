import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import type { ProjectLogo } from "../shared/logos";
import type { T3Project } from "../shared/types";
import { hasTooManyPasses, sniffImage } from "./images";
import { shrink } from "./shrink";
import { cleanSvg } from "./svg";

/** Three times as wide as it shows. */
const WIDTH = 108;
/** A smaller one is a smudge there, and a letter is better. */
const MIN_WIDTH = 64;
const MAX_PIXELS = 20_000_000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_SVG_BYTES = 128 * 1024;
const MAX_PAGE_BYTES = 512 * 1024;
/** How often a folder is looked through again. */
const AGAIN_MS = 6 * 3_600_000;
const MAX_TRIED = 12;
/** One project gets no longer than this, whatever is in it. */
const MAX_MS = 20_000;
const MAX_NAMES = 3_000;

/** Where projects keep it, in the order to look. */
const PLACES = [
  "", "public", "static", "app", "src/app", "assets", "src", "src/assets", "public/icons", "public/images", "public/img", "assets/images", "images", "icons", "resources", "docs", "docs/public", "build", "build/icon.iconset",
];
/** Where one that is made of several keeps the part people see. */
const PARTS = ["web", "site", "www", "website", "frontend", "client", "ios", "macos"];
const GROUPS = ["apps", "packages"];
const MAX_PARTS = 16;

/** What it may be called, the best first. */
const NAMES = [
  /^apple-(?:touch-)?icon(?:-precomposed|-?180(?:x180)?)?\.png$/,
  /^(?:app-?icon|icon|favicon|logo-?mark|mark|logo)\.svg$/,
  /^(?:android-chrome|app-?icon|icon|logo|pwa|web-app-manifest|favicon)[-_]?(?:1024|512|384|256|192|180)(?:x\d+)?(?:@2x)?\.(?:png|webp)$/,
  /^(?:app-?icon|icon|logo-?mark|mark|logo)\.(?:png|webp|jpe?g)$/,
  /^favicon(?:-?96x96)?\.png$/,
  /^favicon\.ico$/,
];
/** What comes with a new project, and says nothing about it. */
const FROM_A_TEMPLATE = /^(?:vite|next|vercel|react|turborepo|window|globe|file)\.svg$|^logo(?:192|512)\.png$/;
/** Between those that are made for a phone's home screen or for any size, and the rest. */
const LINKED = 1.5;
const APP_ICON = 2.5;

/** macOS asks its user before a program may look in here, and a question like that out of nowhere is worse than a letter. */
const ASKS_FIRST = ["Documents", "Desktop", "Downloads", "Library", "Pictures", "Movies", "Music"];

export function mayLookIn(root: string, home = homedir(), platform: string = process.platform): boolean {
  if (!path.isAbsolute(root)) return false;
  const within = path.relative(home, path.resolve(root));
  // Not a whole home folder or disk
  if (within === "" || /^[./\\]*$/.test(within)) return false;
  if (platform !== "darwin") return true;
  return !path.resolve(root).startsWith("/Volumes/") && !ASKS_FIRST.includes(within.split(path.sep)[0]!);
}

export interface FoundLogo extends ProjectLogo {
  mime: "image/png" | "image/svg+xml";
  bytes: Uint8Array;
  /** The file it was, for the tests. */
  file: string;
}

interface Pixels {
  width: number;
  height: number;
  /** Four bytes each. */
  data: Uint8Array;
}

/** The pixels of a PNG, from Bun's own writer: 8 bits each, not interlaced. */
export function readPng(png: Uint8Array): Pixels | null {
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = v.getUint32(16), height = v.getUint32(20);
  const channels = { 2: 3, 6: 4 }[png[25]!];
  if (png[24] !== 8 || !channels || png[28] !== 0) return null;
  const packed: Uint8Array[] = [];
  for (let at = 8; at + 12 <= png.length; ) {
    const length = v.getUint32(at);
    if (String.fromCharCode(...png.subarray(at + 4, at + 8)) === "IDAT") packed.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const line = width * channels;
  const raw = inflateSync(Buffer.concat(packed));
  if (raw.length !== (line + 1) * height) return null;
  const px = new Uint8Array(line * height);
  const data = new Uint8Array(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    const how = raw[y * (line + 1)]!;
    for (let x = 0; x < line; x++) {
      const to = y * line + x;
      const left = x >= channels ? px[to - channels]! : 0;
      const up = y > 0 ? px[to - line]! : 0;
      const corner = x >= channels && y > 0 ? px[to - line - channels]! : 0;
      const near = Math.abs(up - corner), far = Math.abs(left - corner), both = Math.abs(left + up - 2 * corner);
      const paeth = near <= far && near <= both ? left : far <= both ? up : corner;
      px[to] = raw[y * (line + 1) + 1 + x]! + [0, left, up, (left + up) >> 1, paeth][how]!;
    }
    for (let x = 0; x < width; x++) data.set(px.subarray(y * line + x * channels, y * line + (x + 1) * channels), (y * width + x) * 4);
  }
  return { width, height, data };
}

/** Lighter than this is light, and darker than that is dark. */
const LIGHT = 0.8;
const DARK = 0.32;
/** One with this much dark in it loses its shape on a dark page, whatever else is in it. */
const MUCH = 0.34;
const shadeOf = (light: number, dark: number): ProjectLogo["shade"] => (light > LIGHT ? "light" : light < DARK || dark > MUCH ? "dark" : null);
const lightness = (r: number, g: number, b: number) => (0.299 * r + 0.587 * g + 0.114 * b) / 255;
/** Room around one that isn't a full round. */
const INSIDE = 0.6;

/** How to show a picture, from what is in it. */
export function howToShow({ width, height, data }: Pixels): Omit<ProjectLogo, "id"> | null {
  const alpha = (x: number, y: number) => data[(Math.min(height - 1, Math.max(0, Math.round(y))) * width + Math.min(width - 1, Math.max(0, Math.round(x)))) * 4 + 3]!;
  let left = width, right = -1, top = height, bottom = -1;
  let seen = 0, light = 0, dark = 0, colored = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      if (data[at + 3]! < 128) continue;
      const [r, g, b] = [data[at]!, data[at + 1]!, data[at + 2]!];
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      seen++;
      light += lightness(r, g, b);
      if (lightness(r, g, b) < DARK) dark++;
      if (Math.max(r, g, b) - Math.min(r, g, b) > 40) colored++;
    }
  }
  // Next to nothing in it
  if (seen < width * height * 0.02) return null;
  const across = Math.max(right - left + 1, bottom - top + 1);
  const of = across / Math.max(width, height);
  const [cx, cy, r] = [(left + right) / 2, (top + bottom) / 2, across * 0.47];
  const isRound = Array.from({ length: 48 }, (_, i) => (i / 24) * Math.PI).every((a) => alpha(cx + r * Math.cos(a), cy + r * Math.sin(a)) >= 128);
  // An app's icon can have some room around it that has to go
  if (isRound) return { size: round(1 / of), shade: null, plain: false };
  return { size: round(INSIDE / of), shade: shadeOf(light / seen, dark / seen), plain: colored < seen * 0.04 && (dark < seen * 0.1 || dark > seen * 0.8) };
}
const round = (n: number) => Math.round(n * 100) / 100;

const NAMED_COLORS: Record<string, [number, number, number]> = { black: [0, 0, 0], currentcolor: [0, 0, 0], white: [255, 255, 255] };

function rgb(color: string): [number, number, number] | null {
  const hex = /^#([0-9a-f]{3,8})$/.exec(color)?.[1];
  if (hex) {
    const all = hex.length < 6 ? [...hex].map((c) => c + c).join("") : hex;
    return [0, 2, 4].map((i) => parseInt(all.slice(i, i + 2), 16)) as [number, number, number];
  }
  const parts = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(color);
  return parts ? [Number(parts[1]), Number(parts[2]), Number(parts[3])] : (NAMED_COLORS[color] ?? null);
}

/** The same for a drawing, going by the colours it names. */
function howToShowSvg(fills: boolean, colors: string[]): Omit<ProjectLogo, "id"> {
  if (fills) return { size: 1, shade: null, plain: false };
  const known = (colors.length > 0 ? colors : ["black"]).map(rgb);
  // Somewhere in the middle, as far as anyone can tell
  if (known.includes(null)) return { size: INSIDE, shade: null, plain: false };
  const all = known as [number, number, number][];
  const light = all.reduce((sum, c) => sum + lightness(...c), 0) / all.length;
  const dark = all.filter((c) => lightness(...c) < DARK).length / all.length;
  return { size: INSIDE, shade: shadeOf(light, dark), plain: all.every((c) => Math.max(...c) - Math.min(...c) <= 40) && new Set(all.map(String)).size === 1 };
}

/** The largest PNG in an .ico. The older kind of picture in there is hardly ever large enough. */
function fromIco(b: Uint8Array): Uint8Array | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 22 || v.getUint32(0, true) !== 0x10000) return null;
  const pngs = Array.from({ length: Math.min(v.getUint16(4, true), 32) }, (_, i) => 6 + i * 16).flatMap((at) => {
    if (at + 16 > b.length) return [];
    const [size, from] = [v.getUint32(at + 8, true), v.getUint32(at + 12, true)];
    const png = b.subarray(from, from + size);
    return png.length === size && sniffImage(png)?.mime === "image/png" ? [png] : [];
  });
  return pngs.toSorted((x, y) => sniffImage(y)!.width - sniffImage(x)!.width)[0] ?? null;
}

const nameOf = (bytes: Uint8Array) => `logo_${new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 20)}`;
const isSquare = (width: number, height: number) => width / height > 0.75 && width / height < 1.34;

/** Where a file or folder really is, if that is in this folder. A link can lead anywhere. */
async function within(home: string, file: string): Promise<string | null> {
  const real = await realpath(file).catch(() => null);
  return real && (real === home || real.startsWith(home + path.sep)) ? real : null;
}

/** What a file in this folder says, or null when it isn't in there or is too big. */
async function read(home: string, file: string, max: number): Promise<Uint8Array | null> {
  const at = await within(home, file);
  const opened = at && (await open(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null));
  if (!opened) return null;
  try {
    const info = await opened.stat();
    if (!info.isFile() || info.size > max) return null;
    // A folder on the way may have been swapped for a link since, so it has to be the one that is there now
    const there = (await within(home, at)) === at ? await lstat(at).catch(() => null) : null;
    return there?.ino === info.ino && there.dev === info.dev ? await opened.readFile() : null;
  } finally {
    await opened.close();
  }
}

/** Checks a file and makes it small, or null when it can't be a round picture. */
export async function readLogo(name: string, home?: string): Promise<FoundLogo | null> {
  const folder = home ?? (await realpath(path.dirname(name)));
  const file = await within(folder, name);
  const isSvg = file?.toLowerCase().endsWith(".svg");
  const was = file && (await read(folder, file, isSvg ? MAX_SVG_BYTES : MAX_BYTES));
  if (!was) return null;
  if (isSvg) {
    const clean = cleanSvg(new TextDecoder().decode(was));
    if (!clean || !isSquare(clean.width, clean.height)) return null;
    const bytes = new TextEncoder().encode(clean.svg);
    return { id: nameOf(bytes), mime: "image/svg+xml", bytes, file, ...howToShowSvg(clean.fills, clean.colors) };
  }
  const picture = file.toLowerCase().endsWith(".ico") ? fromIco(was) : was;
  const size = picture && sniffImage(picture);
  if (!size || Math.min(size.width, size.height) < MIN_WIDTH || !isSquare(size.width, size.height) || size.width * size.height > MAX_PIXELS || hasTooManyPasses(picture)) return null;
  const bytes = await shrink(picture, { width: WIDTH, as: "png" });
  const pixels = bytes && readPng(bytes);
  const how = pixels && howToShow(pixels);
  return how && { id: nameOf(bytes), mime: "image/png", bytes, file, ...how };
}

const list = async (home: string, dir: string) => {
  const at = await within(home, dir);
  return at ? (await readdir(at).catch(() => [] as string[])).slice(0, MAX_NAMES) : [];
};

/** The icons a page names in its head. */
async function linkedFrom(home: string, page: string, base: string): Promise<string[]> {
  const said = await read(home, page, MAX_PAGE_BYTES);
  if (!said) return [];
  const found: string[] = [];
  new HTMLRewriter()
    .on("link[rel~=icon], link[rel~=apple-touch-icon]", {
      element(el) {
        const href = el.getAttribute("href")?.split(/[?#]/)[0];
        if (href && !FROM_A_TEMPLATE.test(path.posix.basename(href)) && !/^(?:[a-z]+:|\/\/)/i.test(href)) found.push(href.replace(/^\/+/, ""));
      },
    })
    .transform(new TextDecoder().decode(said));
  // The largest are named last
  return found.reverse().flatMap((href) => [path.join(base, "public", href), path.join(base, href)]);
}

/** The icon of an iPhone or Mac app, which is a few folders down. */
async function appIcons(home: string, base: string): Promise<string[]> {
  const found: string[] = [];
  const names = await list(home, base);
  for (const dir of ["", ...names.filter((n) => !n.includes(".") && n !== "node_modules").slice(0, 40)]) {
    for (const assets of ["Assets.xcassets", "Resources/Assets.xcassets"]) {
      const set = path.join(base, dir, assets, "AppIcon.appiconset");
      for (const name of await list(home, set)) if (/\.png$/i.test(name)) found.push(path.join(set, name));
    }
  }
  const sized = await Promise.all(found.slice(0, 40).map(async (file) => ({ file, size: (await lstat(file).catch(() => null))?.size ?? 0 })));
  return sized.toSorted((a, b) => b.size - a.size).map(({ file }) => file).slice(0, 2);
}

/** The logo in a project's folder, looked for where projects keep one. Nothing outside the folder is read. */
export async function findLogo(root: string): Promise<FoundLogo | null> {
  const home = await realpath(root).catch(() => null);
  if (!home || !mayLookIn(home)) return null;
  const top = await list(home, home);
  const bases = [home, ...PARTS.filter((p) => top.includes(p)).map((p) => path.join(home, p))];
  for (const group of GROUPS.filter((g) => top.includes(g))) {
    const parts = (await list(home, path.join(home, group))).filter((n) => !n.startsWith("."));
    const seen = (n: string) => (PARTS.includes(n) || n === "app" ? 0 : 1);
    bases.push(...parts.toSorted((a, b) => seen(a) - seen(b) || a.localeCompare(b)).slice(0, MAX_PARTS).map((n) => path.join(home, group, n)));
  }
  const until = performance.now() + MAX_MS;
  for (const base of bases) {
    const found: { file: string; rank: number }[] = [];
    for (const place of PLACES) {
      const dir = path.join(base, place);
      for (const name of await list(home, dir)) {
        const rank = NAMES.findIndex((n) => n.test(name.toLowerCase()));
        if (rank >= 0 && !FROM_A_TEMPLATE.test(name)) found.push({ file: path.join(dir, name), rank });
      }
    }
    for (const page of ["index.html", "public/index.html"]) {
      for (const file of await linkedFrom(home, path.join(base, page), base)) found.push({ file, rank: LINKED });
    }
    for (const file of await appIcons(home, base)) found.push({ file, rank: APP_ICON });
    for (const { file } of found.toSorted((a, b) => a.rank - b.rank).slice(0, MAX_TRIED)) {
      if (performance.now() > until) return null;
      const logo = await readLogo(file, home).catch(() => null);
      if (logo) return logo;
    }
  }
  return null;
}

/** The logos of the projects on the computer the board runs on. They are kept in memory only, and found again after a restart. */
export class Logos {
  private readonly found = new Map<string, { logo: FoundLogo | null; at: number }>();
  private busy: Promise<void> | null = null;

  constructor(
    private readonly changed: () => void,
    private readonly find: (root: string) => Promise<FoundLogo | null> = findLogo
  ) {}

  /** Looks through the folders it hasn't seen lately, one after the other. Those with an icon of their own in T3 need none. */
  look(projects: Pick<T3Project, "workspaceRoot" | "icon">[], now = Date.now()): Promise<void> {
    const due = [...new Set(projects.filter((p) => !p.icon).map((p) => p.workspaceRoot))].filter((root) => now - (this.found.get(root)?.at ?? -Infinity) >= AGAIN_MS);
    if (due.length === 0) return this.busy ?? Promise.resolve();
    this.busy ??= (async () => {
      let news = false;
      for (const root of due) {
        const logo = await this.find(root).catch(() => null);
        news ||= logo?.id !== this.found.get(root)?.logo?.id;
        this.found.set(root, { logo, at: now });
      }
      if (news) this.changed();
    })()
      // Nobody waits for this, so what goes wrong ends here
      .catch((err) => console.error(`New logos couldn't be shown: ${err instanceof Error ? err.message : err}`))
      .finally(() => (this.busy = null));
    return this.busy;
  }

  of(root: string): ProjectLogo | null {
    const logo = this.found.get(root)?.logo;
    return logo ? { id: logo.id, size: logo.size, shade: logo.shade, plain: logo.plain } : null;
  }

  get(id: string): FoundLogo | null {
    return [...this.found.values()].find(({ logo }) => logo?.id === id)?.logo ?? null;
  }
}
