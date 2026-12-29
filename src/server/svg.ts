/**
 * An SVG from somebody's project, written anew with only the shapes, letters and colours in it. What could
 * run or fetch something is left out, and one that can't be read to the end, or is a lot of work to draw, isn't used at all.
 */

const SHAPES = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "use", "text"]);
const KEPT = new Set([...SHAPES, "svg", "g", "defs", "symbol", "clippath", "mask", "lineargradient", "radialgradient", "stop", "style", "tspan"]);
/** Without these the picture would be another one. */
const NEEDED = new Set(["image", "foreignobject", "pattern", "textpath"]);
/** What can be said about how a part looks, on the part or in a style. */
const LOOKS = new Set(
  (
    "transform opacity color display visibility fill fill-opacity fill-rule clip-rule clip-path mask mask-type " +
    "stroke stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-opacity vector-effect paint-order stop-color stop-opacity " +
    "font-family font-size font-style font-weight letter-spacing text-anchor dominant-baseline"
  ).split(" ")
);
const ATTRIBUTES = new Set(
  (
    "id class style d points x y x1 y1 x2 y2 cx cy r rx ry fx fy fr width height viewBox preserveAspectRatio dx dy offset " +
    "gradientUnits gradientTransform spreadMethod clipPathUnits maskUnits maskContentUnits"
  ).split(" ")
);
const PAINTS = new Set(["fill", "stroke", "stop-color"]);
const MAX_PARTS = 3_000;
const MAX_DEPTH = 60;
/** The most there may be to draw, as the letters it would take to write it out with every copy, mask and clip in its place. */
const MAX_DRAWN = 600_000;
/** Even the shortest part is some work, and so is every letter in a text. */
const EACH = 200;
/** Every part is held against every style, so this is how many of one there may be times the other. */
const MAX_COMPARED = 300_000;

const TOKEN =
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^[<>]*>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/giy;
const ATTRIBUTE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** Nothing written in another way to hide it, and only pointing to something in the picture itself. */
const isSafe = (value: string) => !/[&\\<]|\/\*|@import|expression|javascript:|image\(|image-set|url\(\s*(?!["']?#)/i.test(value);
/** Words, numbers and closed brackets, so that it ends where it seems to. */
const PLAIN = /^(?:[\w\s#%.,:!+/-]|\([\w\s#%.,:+/-]*\))*$/;
const POINTS_TO = /url\(#([\w:.-]+)\)/i;

interface Part {
  /** Its own share, without what is in it. */
  own: number;
  /** The parts it has a copy of, or goes through, by their names. */
  uses: string[];
  classes: Set<string>;
  inside: Part[];
  all?: number;
}

/** What the parts of a class go through, from the styles, and how much more the styles may say. */
interface Styles {
  uses: Map<string, string[]>;
  left: number;
}

export interface CleanSvg {
  svg: string;
  width: number;
  height: number;
  /** Its background reaches all round. */
  fills: boolean;
  colors: string[];
}

export function cleanSvg(source: string): CleanSvg | null {
  const open: { name: string; kept: boolean; part: Part }[] = [];
  const whole: Part = { own: 0, uses: [], classes: new Set(), inside: [] };
  const named = new Map<string, Part[]>();
  const styles: Styles = { uses: new Map(), left: MAX_PARTS };
  const colors: string[] = [];
  let out = "";
  let box: Box | null = null;
  let fills = false;
  let shapes = 0;
  let parts = 0;
  let done = false;

  const text = source.replace(/^\ufeff/, "");
  TOKEN.lastIndex = 0;
  for (let at = 0; at < text.length; at = TOKEN.lastIndex) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(text);
    if (!m || ++parts > MAX_PARTS) return null;
    const [, raw, slash, tag, attributes = "", alone, words] = m;
    const inside = open.at(-1);
    if (!tag) {
      const said = raw ?? words;
      if (!said?.trim() || !inside?.kept) continue;
      if (inside.name === "text" || inside.name === "tspan") {
        out += said.replace(/[&<>]/g, "");
        inside.part.own += said.length * EACH;
      }
      if (inside.name !== "style") continue;
      const sheet = cleanSheet(said, styles, colors);
      if (sheet === null) return null;
      out += sheet;
      continue;
    }
    const name = tag.toLowerCase();
    if (slash) {
      if (open.pop()?.name !== name) return null;
      if (inside!.kept) out += `</${tag}>`;
      done = open.length === 0;
      continue;
    }
    // The first is the picture itself, and nothing comes after it
    if (done || open.length > MAX_DEPTH || (open.length === 0) !== (name === "svg" && open.length === 0)) return null;
    if (NEEDED.has(name)) return null;
    const kept = KEPT.has(name) && (inside?.kept ?? true) && !(name === "svg" && inside);
    const part: Part = { own: EACH + attributes.length, uses: [], classes: new Set(), inside: [] };
    if (kept) {
      const has = new Map<string, string>();
      for (const [, key, double, single] of attributes.matchAll(ATTRIBUTE)) {
        const value = double ?? single ?? "";
        if (/^(?:xlink:)?href$/.test(key!)) {
          if (/^#[\w-]+$/.test(value)) has.set("href", value);
        } else if (!isSafe(value)) continue;
        else if (key === "style") {
          const looks = cleanLooks(value);
          if (!looks) return null;
          if (looks.length > 0) has.set("style", looks.map(([k, v]) => `${k}:${v}`).join(";"));
          part.uses.push(...looks.flatMap(usesOf));
        } else if (ATTRIBUTES.has(key!)) has.set(key!, value.replaceAll('"', "'"));
        else {
          const look = cleanLook(key!, value);
          if (look === null) return null;
          if (look) has.set(key!, look);
          part.uses.push(...usesOf([key!, look || ""]));
        }
      }
      if (name === "use" && has.has("href")) part.uses.push(has.get("href")!.slice(1));
      part.classes = new Set(has.get("class")?.split(/\s+/));
      const id = has.get("id");
      if (id) add(named, id, part);
      (inside?.part ?? whole).inside.push(part);
      if (name === "svg") {
        box = boxOf(has);
        if (!box) return null;
        has.set("viewBox", box.join(" "));
        has.set("width", "108");
        has.set("height", String(Math.round((108 * box[3]) / box[2])));
      }
      const inDefs = open.some((o) => /^(?:defs|clippath|mask|symbol)$/.test(o.name));
      if (SHAPES.has(name) && !inDefs && ++shapes === 1) fills = covers(name, has, box!);
      if (!open.some((o) => o.name === "clippath" || o.name === "mask") && name !== "clippath" && name !== "mask") {
        const styled = [...(has.get("style") ?? "").matchAll(/(?:^|;)(?:fill|stroke|stop-color):([^;]+)/g)].map((c) => c[1]!);
        colors.push(...[...PAINTS].flatMap((k) => has.get(k) ?? []), ...styled);
      }
      out += `<${tag}${name === "svg" ? ' xmlns="http://www.w3.org/2000/svg"' : ""}${[...has].map(([k, v]) => ` ${k}="${v}"`).join("")}${alone}>`;
    }
    if (!alone) open.push({ name, kept, part });
    else done = open.length === 0;
  }
  if (!done || shapes === 0 || (MAX_PARTS - styles.left) * parts > MAX_COMPARED || drawn(whole, named, styles) > MAX_DRAWN) return null;
  return {
    svg: out,
    width: box![2],
    height: box![3],
    fills,
    colors: colors.map((c) => c.trim().toLowerCase()).filter((c) => c !== "none" && c !== "transparent" && !c.startsWith("url(")),
  };
}

function add<T>(to: Map<string, T[]>, name: string, ...what: T[]) {
  const there = to.get(name);
  if (there) there.push(...what);
  else to.set(name, what);
}

/** How much there is to draw in a part. Copies of copies grow fast, and one with itself in it never ends. */
function drawn(part: Part, named: Map<string, Part[]>, styles: Styles): number {
  if (part.all !== undefined) return part.all;
  part.all = Infinity;
  let all = part.own;
  for (const inner of part.inside) all += drawn(inner, named, styles);
  for (const ids of [part.uses, ...[...part.classes].map((c) => styles.uses.get(c) ?? [])]) {
    for (const id of ids) {
      all += EACH;
      for (const other of named.get(id) ?? []) all += drawn(other, named, styles);
      if (all > MAX_DRAWN) return Infinity;
    }
  }
  return (part.all = all);
}

/** What a look goes through on its way to the page. Colours are cheap, wherever they come from. */
const usesOf = ([key, value]: [string, string]) => (key === "clip-path" || key === "mask" ? (POINTS_TO.exec(value)?.slice(1) ?? []) : []);

/** One look, empty when it isn't one to keep, or null when the picture would be another one without it. */
function cleanLook(key: string, raw: string): string | null {
  const value = raw.replace(/["']/g, "").trim();
  // Dashes can be so short that there is no end to them
  if (key === "stroke-dasharray") return ["", "0", "none"].includes(value) ? "" : null;
  if (!LOOKS.has(key) || !isSafe(value) || !PLAIN.test(value)) return "";
  if (key === "clip-path" || key === "mask") return /^url\(#[\w:.-]+\)$/i.test(value) ? value : "";
  return value;
}

function cleanLooks(text: string): [string, string][] | null {
  const looks: [string, string][] = [];
  for (const one of text.split(";")) {
    const colon = one.indexOf(":");
    const key = one.slice(0, Math.max(0, colon)).trim().toLowerCase();
    const value = cleanLook(key, one.slice(colon + 1));
    if (value === null) return null;
    if (value) looks.push([key, value]);
  }
  return looks;
}

/** Which parts a style is about, in up to three steps. */
const isPick = (pick: string) => {
  const steps = pick.split(/[\s>]+/);
  return steps.length <= 3 && steps.every((s) => /^[\w.#*:-]+$/.test(s));
};

/** The styles of a drawing, or null when they do more than say how its parts look. */
function cleanSheet(text: string, styles: Styles, colors: string[]): string | null {
  if (!isSafe(text)) return null;
  const pieces = text.split(/([{}])/);
  if (pieces.length > MAX_PARTS) return null;
  let out = "";
  let depth = 0;
  for (let i = 0; i < pieces.length; i += 2) {
    const [said, then, next] = [pieces[i]!.trim(), pieces[i + 1], pieces[i + 3]];
    if (then !== "{") {
      // Between two rules, or after the last
      if (said || (then ? --depth < 0 : depth > 0)) return null;
      out += then ?? "";
    } else if (/^@media\b/i.test(said) && depth === 0 && PLAIN.test(said.slice(1))) {
      // Board says what it stands on, not the browser
      out += `${said.replace(/prefers-color-scheme\s*:\s*dark/i, "max-width: 0")}{`;
      depth++;
    } else {
      const picks = said.split(",").map((s) => s.trim());
      const looks = next === "}" ? cleanLooks(pieces[i + 2]!) : null;
      if (!looks || !picks.every(isPick)) return null;
      const uses = looks.flatMap(usesOf);
      // Every part would be looked at for each of these
      styles.left -= picks.length * Math.max(1, uses.length);
      if (styles.left < 0) return null;
      for (const pick of uses.length > 0 ? picks : []) {
        // Which parts another kind of rule is about isn't worked out
        if (!/^\.[\w-]+$/.test(pick)) return null;
        add(styles.uses, pick.slice(1), ...uses);
      }
      for (const [key, value] of looks) if (PAINTS.has(key)) colors.push(value);
      out += `${picks.join(",")}{${looks.map(([k, v]) => `${k}:${v}`).join(";")}}`;
      i += 2;
    }
  }
  return out;
}

type Box = [x: number, y: number, width: number, height: number];

function boxOf(has: Map<string, string>): Box | null {
  const four = has.get("viewBox")?.trim().split(/[\s,]+/).map(Number);
  const box = four?.length === 4 ? four : [0, 0, ...[has.get("width"), has.get("height")].map((v) => Number(v?.replace(/px$/, "") ?? NaN))];
  return box.every(Number.isFinite) && box[2]! > 0 && box[3]! > 0 ? (box as Box) : null;
}

/** Whether a first shape is the background: as wide and high as the picture, or a disc that touches its edges. */
function covers(name: string, has: Map<string, string>, [, , width, height]: Box): boolean {
  if (has.get("fill") === "none" || has.has("transform")) return false;
  const number = (key: string, whole: number) => {
    const value = has.get(key) ?? "0";
    return value.endsWith("%") ? (parseFloat(value) / 100) * whole : parseFloat(value);
  };
  if (name === "rect") return number("width", width) >= width * 0.98 && number("height", height) >= height * 0.98;
  if (name === "path") {
    const d = has.get("d")?.trim() ?? "";
    // Drawn as four lines from the corner, which doesn't take many words
    const [, w, h] = (d.length < 200 && /^m\s*0[\s,]*0\s*h\s*([\d.]+)\s*v\s*([\d.]+)\s*h\s*-?[\d.]+\s*(?:v\s*-?[\d.]+\s*)?z?$/i.exec(d)) || [];
    return Number(w) >= width * 0.98 && Number(h) >= height * 0.98;
  }
  return name === "circle" && number("r", width) >= width * 0.48 && Math.abs(width - height) < width * 0.02;
}
