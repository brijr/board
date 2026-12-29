import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { iconSvg } from "../scripts/icons";
import { COLORS, SHOWS_NEEDS_YOU, asLine, drawing, lightFor, tabIcon, type Circle, type MarkSize } from "../src/shared/mark";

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

test("three equal dots, one on top of two, that stay apart", () => {
  const between = (a: Circle, b: Circle) => Math.hypot(a.x - b.x, a.y - b.y) - a.r - b.r;
  for (const size of SIZES) {
    const { dots, light } = drawing(size);
    const [top, left] = dots as [Circle, Circle];
    expect([left.r, light.r]).toEqual([top.r, top.r]);
    expect(light.y).toBe(left.y);
    expect(top.y).toBeLessThan(left.y);
    expect([top.x, left.x + light.x]).toEqual([size / 2, size]);
    for (const gap of [between(left, light), between(top, left), between(top, light)]) expect(gap).toBeGreaterThanOrEqual(2);
    // The edges fall between pixels
    for (const { x, y, r } of [...dots, light]) for (const edge of [x - r, x + r, y - r, y + r]) expect(edge).toBe(Math.round(edge));
  }
  // The artwork is 112 wide and 104 high, with dots of 24
  const { dots, light } = drawing(32);
  const quarter = [[56, 24], [24, 80], [88, 80]].map(([x, y]) => ({ x: x! / 4 + 2, y: y! / 4 + 3, r: 24 / 4, hole: 0 }));
  expect([...dots, light]).toEqual(quarter);
});

test("the lights differ in shape, not only in color", () => {
  for (const size of SIZES) {
    const { light } = drawing(size);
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
  }
});

test("the widget has the same drawing", () => {
  // It counts from the edges of the outer dots
  const discs = read("ios/Widget/Mark.swift").match(/Disc\(x: .*\)/g)!.map((line) => line.match(/\d+/g)!.map(Number));
  const { dots, light } = drawing(32);
  const at = ({ x, y }: Circle) => [x - 2, y - 3];
  expect(discs).toEqual([
    ...dots.map((dot) => [...at(dot), dot.r]),
    [...at(light), drawing(32, "no-connection").light.r, light.r, drawing(32, "needs-you").light.hole, 0],
  ]);
});

test("the icons and the page's colors are the ones in the drawing", () => {
  expect(read("src/web/favicon.svg")).toBe(tabIcon());
  expect(read("src/web/icon.svg")).toBe(iconSvg());
  const css = read("src/web/styles.css");
  for (const theme of ["light", "dark"] as const) expect(css).toContain(`--logo-connected: ${COLORS[theme].connected.toLowerCase()};`);
  expect(css).toContain(`--logo-needs-you: ${COLORS.light["needs-you"].toLowerCase()};`);
});
