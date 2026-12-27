import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { iconSvg } from "../scripts/icons";
import { COLORS, SHOWS_NEEDS_YOU, asLine, drawing, lightFor, tabIcon, type MarkSize } from "../src/shared/mark";

const read = (file: string) => readFileSync(path.join(import.meta.dir, "..", file), "utf8");
const SIZES: MarkSize[] = [16, 20, 32];

test("no connection comes before something that waits", () => {
  expect(lightFor(true, 0)).toBe("connected");
  expect(lightFor(true, 2, true)).toBe("needs-you");
  expect(lightFor(false, 2, true)).toBe("no-connection");
  expect(lightFor(false, 0)).toBe("no-connection");
});

test("amber is switched off in one place, and then there is only green and grey", () => {
  expect(lightFor(true, 2, false)).toBe("connected");
  expect(lightFor(false, 2, false)).toBe("no-connection");
  expect(lightFor(true, 2)).toBe(SHOWS_NEEDS_YOU ? "needs-you" : "connected");
  // The widget can't read ours, so it has to say the same
  expect(read("ios/Widget/Mark.swift")).toContain(`static let showsNeedsYou = ${SHOWS_NEEDS_YOU}\n`);
});

test("the lights differ in shape, not only in color", () => {
  for (const size of SIZES) {
    const { dot, light } = drawing(size);
    const open = drawing(size, "needs-you").light;
    const small = drawing(size, "no-connection").light;
    expect(open).toMatchObject({ x: light.x, y: light.y, r: light.r });
    expect(open.hole).toBeGreaterThan(0);
    expect(small.r).toBeLessThan(light.r);
    // Drawn as a line, it reaches as far out and in
    for (const c of [light, open, small]) {
      const { r, width } = asLine(c);
      expect([r + width / 2, r - width / 2]).toEqual([c.r, c.hole]);
    }
    expect(light.x - light.r - (dot.x + dot.r)).toBe(size === 32 ? 4 : 2);
  }
});

test("the icons and the page's colors are the ones in the drawing", () => {
  expect(read("src/web/favicon.svg")).toBe(tabIcon());
  expect(read("src/web/icon.svg")).toBe(iconSvg());
  const css = read("src/web/styles.css");
  for (const theme of ["light", "dark"] as const) expect(css).toContain(`--logo-connected: ${COLORS[theme].connected.toLowerCase()};`);
  expect(css).toContain(`--logo-needs-you: ${COLORS.light["needs-you"].toLowerCase()};`);
});
