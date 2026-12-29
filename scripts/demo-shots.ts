// Made-up screenshots for the demo board: flat blocks that read as an app at a glance, drawn
// straight into a PNG so the demo needs no image files.
import type { Shot } from "../demo/posts";
import { encodePng } from "./png";

type Rgb = [number, number, number];
type Box = { x: number; y: number; w: number; h: number; c: Rgb };

const hex = (h: string): Rgb => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb;

function draw(width: number, height: number, bg: Rgb, boxes: Box[]): Uint8Array {
  const px = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) px.set(bg, i * 3);
  for (const b of boxes) {
    for (let y = Math.max(0, b.y); y < Math.min(height, b.y + b.h); y++) {
      for (let x = Math.max(0, b.x); x < Math.min(width, b.x + b.w); x++) px.set(b.c, (y * width + x) * 3);
    }
  }
  return encodePng(width, height, px);
}

const ink = hex("#18181b");
const line = hex("#e4e4e7");
const soft = hex("#f4f4f5");
const mute = hex("#a1a1aa");

export const drawShot = ([kind, accent, seed]: Shot): Uint8Array =>
  (kind === "phone" ? phoneShot : desktopShot)(accent, seed);

/** A desktop page: header, sidebar, a heading and a grid of cards in the accent color. */
export function desktopShot(accent: string, seed = 0): Uint8Array {
  const a = hex(accent);
  const W = 1280, H = 800;
  const boxes: Box[] = [
    { x: 0, y: 0, w: W, h: 64, c: hex("#ffffff") },
    { x: 0, y: 64, w: W, h: 1, c: line },
    { x: 32, y: 22, w: 120, h: 20, c: ink },
    { x: W - 152, y: 16, w: 120, h: 32, c: a },
    { x: 0, y: 65, w: 240, h: H - 65, c: soft },
    ...[0, 1, 2, 3, 4].map((i) => ({ x: 32, y: 104 + i * 44, w: 140 - ((i + seed) % 3) * 24, h: 14, c: i === 1 ? a : mute })),
    { x: 288, y: 112, w: 360, h: 32, c: ink },
    { x: 288, y: 160, w: 520, h: 14, c: mute },
  ];
  for (let i = 0; i < 6; i++) {
    const x = 288 + (i % 3) * 320, y = 220 + Math.floor(i / 3) * 280;
    boxes.push({ x, y, w: 296, h: 256, c: line });
    boxes.push({ x: x + 1, y: y + 1, w: 294, h: 254, c: hex("#ffffff") });
    boxes.push({ x: x + 24, y: y + 24, w: 248, h: 120, c: (i + seed) % 2 ? a : soft });
    boxes.push({ x: x + 24, y: y + 168, w: 180, h: 16, c: ink });
    boxes.push({ x: x + 24, y: y + 196, w: 220, h: 12, c: mute });
  }
  return draw(W, H, hex("#fafafa"), boxes);
}

/** A phone screen: status bar, title, a list of rows and a button. */
export function phoneShot(accent: string, seed = 0): Uint8Array {
  const a = hex(accent);
  const W = 390, H = 844;
  const boxes: Box[] = [
    { x: 24, y: 18, w: 44, h: 12, c: ink },
    { x: W - 80, y: 18, w: 56, h: 12, c: ink },
    { x: 24, y: 80, w: 200, h: 28, c: ink },
    { x: 24, y: 124, w: 280, h: 12, c: mute },
  ];
  for (let i = 0; i < 7; i++) {
    const y = 168 + i * 76;
    boxes.push({ x: 24, y, w: 44, h: 44, c: (i + seed) % 3 === 0 ? a : soft });
    boxes.push({ x: 84, y: y + 6, w: 160 + ((i * 37) % 80), h: 14, c: ink });
    boxes.push({ x: 84, y: y + 28, w: 120 + ((i * 53) % 90), h: 10, c: mute });
    boxes.push({ x: 24, y: y + 60, w: W - 48, h: 1, c: line });
  }
  boxes.push({ x: 24, y: H - 96, w: W - 48, h: 52, c: a });
  return draw(W, H, hex("#ffffff"), boxes);
}

/** Logos for the projects that have no icon in T3. */
export const logos: Record<string, string> = {
  // An open book
  docs: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#4f46e5"/><path d="M30 23c-4-3-9-4-15-4v24c6 0 11 1 15 4zM34 23c4-3 9-4 15-4v24c-6 0-11 1-15 4z" fill="#fff"/></svg>`,
  // Two leaves of one plant
  mobile: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M30 60C12 60 4 46 4 26c18 0 26 12 26 34z" fill="#0d9488"/><path d="M34 60c0-30 8-46 26-56 2 32-6 52-26 56z" fill="#14b8a6"/></svg>`,
};
