/**
 * Draws the logo into PNGs with nothing but Bun: here the pictures an iPhone shows while Board opens
 * from the Home Screen (`apple-touch-startup-image`), and the icons in icons.ts.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { COLORS, drawing, type Circle } from "../src/shared/mark";
import { encodePng } from "./png";

export interface SplashSpec {
  id: string;
  w: number;
  h: number;
  deviceWidth: number;
  deviceHeight: number;
  dpr: number;
}

export const SPLASH_SPECS: readonly SplashSpec[] = [
  { id: "1320x2868", w: 1320, h: 2868, deviceWidth: 440, deviceHeight: 956, dpr: 3 },
  { id: "1206x2622", w: 1206, h: 2622, deviceWidth: 402, deviceHeight: 874, dpr: 3 },
  { id: "1290x2796", w: 1290, h: 2796, deviceWidth: 430, deviceHeight: 932, dpr: 3 },
  { id: "1179x2556", w: 1179, h: 2556, deviceWidth: 393, deviceHeight: 852, dpr: 3 },
  { id: "1170x2532", w: 1170, h: 2532, deviceWidth: 390, deviceHeight: 844, dpr: 3 },
  { id: "1125x2436", w: 1125, h: 2436, deviceWidth: 375, deviceHeight: 812, dpr: 3 },
  { id: "750x1334", w: 750, h: 1334, deviceWidth: 375, deviceHeight: 667, dpr: 2 },
];

export type Dot = Pick<Circle, "x" | "y" | "r">;
type Rgb = readonly number[];
export const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/**
 * The dots of a logo, each with its color, in the middle of a plain one. `of` is how large the square is
 * that they are drawn in, and `size` how large it is on the picture.
 */
export function markPixels(w: number, h: number, background: string, dots: ReadonlyArray<readonly [Dot, string]>, of: number, size: number): Uint8Array {
  const pixels = new Uint8Array(w * h * 3);
  const back = rgb(background);
  const row = Uint8Array.from({ length: w * 3 }, (_, i) => back[i % 3]!);
  for (let y = 0; y < h; y++) pixels.set(row, y * w * 3);

  const scale = size / of;
  for (const [circle, color] of dots) {
    const cx = w / 2 + (circle.x - of / 2) * scale;
    const cy = h / 2 + (circle.y - of / 2) * scale;
    const r = circle.r * scale;
    const paint = rgb(color);
    for (let y = Math.floor(cy - r) - 1; y <= cy + r + 1; y++) {
      for (let x = Math.floor(cx - r) - 1; x <= cx + r + 1; x++) {
        const covered = Math.max(0, Math.min(1, r + 0.5 - Math.hypot(x + 0.5 - cx, y + 0.5 - cy)));
        const at = (y * w + x) * 3;
        for (let i = 0; i < 3; i++) pixels[at + i] = Math.round(pixels[at + i]! + (paint[i]! - pixels[at + i]!) * covered);
      }
    }
  }
  return pixels;
}

export async function generateSplashScreens(outDir: string): Promise<void> {
  const splashDir = path.join(outDir, "splash");
  await mkdir(splashDir, { recursive: true });
  const writes: Array<Promise<void>> = [];
  const { dots, light } = drawing(32);
  for (const { id, w, h } of SPLASH_SPECS) {
    for (const theme of ["light", "dark"] as const) {
      // The page's own background, about a fifth of the screen wide
      const colored = [...dots.map((dot) => [dot, COLORS[theme].dot] as const), [light, COLORS[theme].connected] as const];
      const pixels = markPixels(w, h, theme === "dark" ? "#101010" : "#FFFFFF", colored, 32, Math.round(w * 0.19));
      writes.push(writeFile(path.join(splashDir, `${id}-${theme}.png`), encodePng(w, h, pixels)));
    }
  }
  await Promise.all(writes);
}
