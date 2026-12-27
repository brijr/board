/**
 * Redraws every icon from src/shared/mark.ts: `bun run icons`. They are kept in git, so this is only
 * needed after the logo changes.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { COLORS, drawing, tabIcon } from "../src/shared/mark";
import { encodePng } from "./png";
import { markPixels } from "./splash";

const root = path.resolve(import.meta.dir, "..");
const web = path.join(root, "src", "web");

const TILE = "#0A0A0A";
/** The logo's square on an icon. Both dots stay well inside the circle some phones cut an icon to. */
const MARK = 0.75;
/** How round the corners are where nothing else rounds them. */
const CORNER = 116 / 512;

/** The logo on black, out to the edges. */
const square = (size: number) => markPixels(size, size, TILE, "dark", size * MARK);

/** The same with round corners, clear outside of them. */
function rounded(size: number): Uint8Array {
  const from = square(size);
  const out = new Uint8Array(size * size * 4);
  const r = size * CORNER;
  // How far a pixel is into the corner, from where its circle has its middle
  const into = (at: number) => Math.max(0, Math.abs(at + 0.5 - size / 2) - (size / 2 - r));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const at = y * size + x;
      out.set(from.subarray(at * 3, at * 3 + 3), at * 4);
      out[at * 4 + 3] = Math.round(255 * Math.max(0, Math.min(1, r + 0.5 - Math.hypot(into(x), into(y)))));
    }
  }
  return out;
}

const roundedPng = (size: number) => encodePng(size, size, rounded(size), 4);
const squarePng = (size: number) => encodePng(size, size, square(size));

/** For browsers that don't take an SVG. */
function ico(sizes: number[]): Uint8Array {
  const pictures = sizes.map(roundedPng);
  const head = Buffer.alloc(6 + sizes.length * 16);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let at = head.length;
  for (const [i, size] of sizes.entries()) {
    const entry = 6 + i * 16;
    head[entry] = head[entry + 1] = size;
    head.writeUInt16LE(1, entry + 4);
    head.writeUInt16LE(32, entry + 6);
    head.writeUInt32LE(pictures[i]!.length, entry + 8);
    head.writeUInt32LE(at, entry + 12);
    at += pictures[i]!.length;
  }
  return Buffer.concat([head, ...pictures]);
}

export function iconSvg(): string {
  const scale = (512 * MARK) / 32;
  const { dot, light } = drawing(32);
  const circle = (c: typeof dot, color: string) =>
    `  <circle cx="${256 + (c.x - 16) * scale}" cy="256" r="${c.r * scale}" fill="${color}" />\n`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="${512 * CORNER}" fill="${TILE}" />
${circle(dot, COLORS.dark.dot)}${circle(light, COLORS.dark.connected)}</svg>
`;
}

if (import.meta.main) {
  await Promise.all([
    writeFile(path.join(web, "favicon.svg"), tabIcon()),
    writeFile(path.join(web, "favicon.ico"), ico([16, 32, 48])),
    writeFile(path.join(web, "icon.svg"), iconSvg()),
    writeFile(path.join(web, "icon-192.png"), roundedPng(192)),
    writeFile(path.join(web, "icon-512.png"), roundedPng(512)),
    // Android cuts this one to its own shape, and iOS the two others
    writeFile(path.join(web, "icon-maskable-512.png"), squarePng(512)),
    writeFile(path.join(web, "apple-touch-icon.png"), squarePng(180)),
    writeFile(path.join(root, "ios/App/Assets.xcassets/AppIcon.appiconset/icon.png"), squarePng(1024)),
  ]);
  console.log("Redrew the icons. Look at them before you commit.");
}
