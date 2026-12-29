import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { encodePng } from "../scripts/png";
import { findLogo, howToShow, Logos, mayLookIn, readLogo, readPng } from "../src/server/logos";
import { cleanSvg } from "../src/server/svg";
import type { BoardState } from "../src/shared/types";
import { ProjectAvatar, ProjectIconsContext, ProjectLogosContext } from "../src/web/components/Icons";
import { cleanUp, start } from "./agent-board";
import { layered } from "./odd-pictures";

const dirs: string[] = [];
afterEach(() => {
  cleanUp();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A project folder with these files in it. */
function project(files: Record<string, string | Uint8Array>): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "board-logo-")));
  dirs.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
  return root;
}

type Color = [number, number, number, number];
const CLEAR: Color = [0, 0, 0, 0];
const picture = (width: number, height: number, at: (x: number, y: number) => Color) =>
  encodePng(width, height, new Uint8Array(Array.from({ length: width * height }, (_, i) => at(i % width, Math.floor(i / width))).flat()), 4);
const full = (color: Color, size = 200) => picture(size, size, () => color);
/** A bar in the middle of nothing. */
const bar = (color: Color) => picture(100, 100, (x, y) => (x >= 30 && x < 70 && y >= 10 && y < 90 ? color : CLEAR));
const BLUE: Color = [30, 90, 230, 255];
const svg = (inside: string, attributes = 'viewBox="0 0 24 24"') => `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${inside}</svg>`;
const found = async (files: Record<string, string | Uint8Array>) => {
  const root = project(files);
  const logo = await findLogo(root);
  return logo && path.relative(root, logo.file);
};

describe("finding a project's logo", () => {
  test("the best of what is there, where projects keep it", async () => {
    const png = full(BLUE);
    const icon = svg(`<path fill="#1e5ae6" d="M4 4h16v16z"/>`);
    expect(await found({ "public/favicon.png": png, "public/apple-touch-icon.png": png })).toBe("public/apple-touch-icon.png");
    expect(await found({ "public/favicon.png": png, "app/icon.svg": icon })).toBe("app/icon.svg");
    expect(await found({ "src/app/icon-512x512.png": png })).toBe("src/app/icon-512x512.png");
    expect(await found({ "apps/api/logo.png": png, "apps/web/public/logo.png": png })).toBe("apps/web/public/logo.png");
    expect(await found({ "ios/Shop/Assets.xcassets/AppIcon.appiconset/icon.png": png })).toBe("ios/Shop/Assets.xcassets/AppIcon.appiconset/icon.png");
    expect(await found({ "index.html": `<link rel="shortcut icon" href="/brand/round.png?v=2">`, "public/brand/round.png": png })).toBe("public/brand/round.png");
    expect(await found({ "README.md": "# Shop", "public/hero.png": png, "node_modules/x/logo.png": png })).toBeNull();
  });

  test("not one that is broken, small, wide, huge or came with a template", async () => {
    const good = full(BLUE);
    expect(await found({ "public/apple-touch-icon.png": "not a picture", "public/logo.png": good })).toBe("public/logo.png");
    expect(await found({ "public/logo.png": full(BLUE, 32) })).toBeNull();
    expect(await found({ "public/logo.png": picture(400, 100, () => BLUE) })).toBeNull();
    expect(await found({ "public/logo.svg": svg(`<path d="M0 0h9"/>`, 'viewBox="0 0 200 40"') })).toBeNull();
    expect(await found({ "public/logo.svg": svg(`<path d="${"M0 0h9".repeat(30_000)}"/>`) })).toBeNull();
    expect(await found({ "public/logo.png": full(CLEAR) })).toBeNull();
    expect(await found({ "public/logo512.png": good, "public/vite.svg": svg(`<path d="M0 0h9"/>`), "index.html": `<link rel="icon" href="/vite.svg">` })).toBeNull();
    // Says that it is far larger than it is
    const bomb = Uint8Array.from(good);
    new DataView(bomb.buffer).setUint32(16, 29_000);
    new DataView(bomb.buffer).setUint32(20, 29_000);
    expect(await found({ "public/logo.png": bomb })).toBeNull();
  });

  test("nothing outside the folder, however it is linked", async () => {
    const outside = project({ "logo.png": full(BLUE), "public/icon.png": full(BLUE) });
    const root = project({ "index.html": `<link rel="icon" href="../../${path.basename(outside)}/logo.png"><link rel="icon" href="https://example.com/logo.png">` });
    symlinkSync(path.join(outside, "logo.png"), path.join(root, "logo.png"));
    symlinkSync(path.join(outside, "public"), path.join(root, "public"));
    expect(await findLogo(root)).toBeNull();
    // One to somewhere else in the folder is fine
    const inside = project({ "brand/mark.png": full(BLUE) });
    symlinkSync(path.join(inside, "brand/mark.png"), path.join(inside, "logo.png"));
    expect((await findLogo(inside))?.file).toBe(path.join(inside, "brand/mark.png"));
    // Nor what a page out there says about a picture in here
    const other = project({ "index.html": `<link rel="icon" href="brand/round.png">` });
    const linked = project({ "web/brand/round.png": full(BLUE), "web/logo.txt": "" });
    symlinkSync(other, path.join(linked, "web/public"));
    expect(await findLogo(linked)).toBeNull();
    writeFileSync(path.join(linked, "web/index.html"), `<link rel="icon" href="brand/round.png">`);
    expect((await findLogo(linked))?.file).toBe(path.join(linked, "web/brand/round.png"));
    expect(await findLogo(path.join(root, "gone"))).toBeNull();
  });

  test("not where macOS would ask first, nor in a whole home folder", () => {
    const home = "/home/ada";
    expect(mayLookIn("/home/ada/code/shop", home, "darwin")).toBe(true);
    expect(mayLookIn("/opt/shop", home, "darwin")).toBe(true);
    for (const root of ["/home/ada/Documents/shop", "/home/ada/Desktop/shop", "/home/ada/Library/Mobile Documents/shop", "/Volumes/disk/shop", "/home/ada", "/home", "/", "shop", ""]) {
      expect([root, mayLookIn(root, home, "darwin")]).toEqual([root, false]);
    }
    expect(mayLookIn("/home/ada/Documents/shop", "/home/ada", "linux")).toBe(true);
  });
});

describe("how a logo shows", () => {
  test("small, and with every pixel where it was", async () => {
    const root = project({ "logo.png": picture(300, 300, (x, y) => (x < 150 ? [250, 0, 0, 255] : y < 150 ? [0, 250, 0, 255] : [0, 0, 250, 255])) });
    const logo = (await readLogo(path.join(root, "logo.png")))!;
    const { width, height, data } = readPng(logo.bytes)!;
    expect([width, height]).toEqual([108, 108]);
    const at = (x: number, y: number) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)].map((n) => Math.round(n / 50));
    expect([at(20, 50), at(90, 20), at(90, 90)]).toEqual([[5, 0, 0, 5], [0, 5, 0, 5], [0, 0, 5, 5]]);
  });

  test("to the edge when it goes all round, and with room when it doesn't", () => {
    const show = (png: Uint8Array) => howToShow(readPng(png)!);
    expect(show(full(BLUE))).toEqual({ size: 1, shade: null, plain: false });
    // An app's icon with a tenth of nothing around it
    expect(show(picture(100, 100, (x, y) => (x >= 10 && x < 90 && y >= 10 && y < 90 ? BLUE : CLEAR)))).toEqual({ size: 1.25, shade: null, plain: false });
    expect(show(bar(BLUE))).toMatchObject({ size: 0.75, plain: false });
    expect(show(bar([0, 0, 0, 255]))).toEqual({ size: 0.75, shade: "dark", plain: true });
    expect(show(bar([255, 255, 255, 255]))).toEqual({ size: 0.75, shade: "light", plain: true });
    expect(show(bar([20, 20, 90, 255]))).toEqual({ size: 0.75, shade: "dark", plain: false });
    // Black and white at once can't be turned around
    expect(show(picture(100, 100, (x, y) => (y < 10 || y >= 90 || x < 30 || x >= 70 ? CLEAR : x < 50 ? [0, 0, 0, 255] : [255, 255, 255, 255])))).toEqual({ size: 0.75, shade: "dark", plain: false });
  });

  test("one that is gone over again and again isn't read", async () => {
    const root = project({ "logo.jpg": layered(400, 400, 10), "layers.jpg": layered(400, 400, 30), "many.jpg": layered(400, 400, 20_000) });
    expect(await readLogo(path.join(root, "logo.jpg"))).not.toBeNull();
    const began = performance.now();
    for (const name of ["layers.jpg", "many.jpg"]) expect([name, await readLogo(path.join(root, name))]).toEqual([name, null]);
    expect(performance.now() - began).toBeLessThan(500);
  });

  test("a drawing is as wide as it says, however long it takes to say so", async () => {
    const long = (n: string) => `${n}.${"0".repeat(60_000)}`;
    const root = project({
      "icon.svg": svg(`<path d="M4 4h9z"/>`, `viewBox="${long("0")} 0 ${long("24")} 24"`),
      "wide.svg": svg(`<path d="M4 4h9z"/>`, `viewBox="0 0 48 ${long("24")}"`),
      "endless.svg": svg(`<path d="M4 4h9z"/>`, `viewBox="0 0 24 ${"9".repeat(60_000)}"`),
    });
    const began = performance.now();
    expect(new TextDecoder().decode((await readLogo(path.join(root, "icon.svg")))!.bytes)).toContain('viewBox="0 0 24 24"');
    expect(await readLogo(path.join(root, "wide.svg"))).toBeNull();
    expect(await readLogo(path.join(root, "endless.svg"))).toBeNull();
    expect(performance.now() - began).toBeLessThan(500);
  });

  test("a drawing goes by its colours", async () => {
    const show = async (drawing: string) => {
      const { size, shade, plain } = (await readLogo(path.join(project({ "icon.svg": drawing }), "icon.svg")))!;
      return [size, shade, plain];
    };
    expect(await show(svg(`<rect width="24" height="24" rx="6" fill="#123"/><path fill="#fff" d="M4 4h9z"/>`))).toEqual([1, null, false]);
    expect(await show(svg(`<circle cx="12" cy="12" r="12" fill="red"/>`))).toEqual([1, null, false]);
    expect(await show(svg(`<path fill="#fff" d="M0 0h24v24H0z"/><path d="M4 4h9z"/>`))).toEqual([1, null, false]);
    expect(await show(svg(`<path d="M4 4h9z"/>`))).toEqual([0.6, "dark", true]);
    expect(await show(svg(`<path fill="currentColor" d="M4 4h9z"/>`))).toEqual([0.6, "dark", true]);
    expect(await show(svg(`<path fill="#fff" d="M4 4h9z"/>`))).toEqual([0.6, "light", true]);
    expect(await show(svg(`<path fill="#1e5ae6" d="M4 4h9z"/>`))).toEqual([0.6, null, false]);
  });
});

describe("a drawing somebody else made", () => {
  test("keeps its shapes and colours", () => {
    const clean = cleanSvg(
      `<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><!-- made by hand --><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="48px" height="48px"><title>Shop</title><defs><linearGradient id="a"><stop offset="0" stop-color="#f00"/></linearGradient></defs><style>.b{fill:#00f}@media (prefers-color-scheme: dark){.b{fill:#fff}}</style><g transform="scale(2)"><path class="b" d="M0 0h9"/><use xlink:href="#a"/><path fill="url(#a)" d="M1 1h9"/></g></svg>`
    )!;
    expect(clean.svg).toBe(
      `<svg xmlns="http://www.w3.org/2000/svg" width="108" height="108" viewBox="0 0 48 48"><defs><linearGradient id="a"><stop offset="0" stop-color="#f00"/></linearGradient></defs><style>.b{fill:#00f}@media (max-width: 0){.b{fill:#fff}}</style><g transform="scale(2)"><path class="b" d="M0 0h9"/><use href="#a"/><path fill="url(#a)" d="M1 1h9"/></g></svg>`
    );
  });

  test("loses all that could run or fetch something", () => {
    const shape = `<path d="M0 0h9"/>`;
    const made = 'viewBox="0 0 24 24" width="108" height="108"';
    const same = svg(shape, made);
    for (const bad of [
      `<script>alert(1)</script>`, `<script href="https://example.com/x.js"/>`, `<SCRIPT>1</SCRIPT>`, `<metadata><script>1</script></metadata>`,
      `<animate attributeName="href" to="javascript:1"/>`, `<set attributeName="onload" to="x"/>`, `<a href="javascript:alert(1)"><path d="M9 9h9"/></a>`, `<filter id="f"><feImage href="https://example.com/x"/></filter>`,
      `<svg onload="x"><path d="M9 9h9"/></svg>`, `<x:script>1</x:script>`,
    ]) expect([bad, cleanSvg(svg(shape + bad))?.svg]).toEqual([bad, same]);
    for (const [bad, left] of [
      [`<path d="M0 0h9" onclick="alert(1)" onload='x'/>`, `<path d="M0 0h9"/>`],
      [`<path d="M0 0h9" fill="url(https://example.com/x)"/>`, `<path d="M0 0h9"/>`],
      [`<path d="M0 0h9" style="fill:u\\72l(https://example.com/x)"/>`, `<path d="M0 0h9"/>`],
      [`<path d="M0 0h9" style="fill:&#117;rl(//example.com)"/>`, `<path d="M0 0h9"/>`],
      [`<path d="M0 0h9" style='fill:red'/>`, `<path d="M0 0h9" style="fill:red"/>`],
      [`<path d="M0 0h9"/><use href="https://example.com/x.svg#a"/>`, `<path d="M0 0h9"/><use/>`],
      [`<path d="M0 0h9"/><text x="2">Hi &lt;b&gt;</text>`, `<path d="M0 0h9"/><text x="2">Hi lt;bgt;</text>`],
    ]) expect(cleanSvg(svg(bad!))?.svg).toBe(svg(left!, made));
  });

  test("isn't used when it can't be read to the end, or would be another picture", () => {
    for (const bad of [
      "", "hello", `<html><svg viewBox="0 0 1 1"></svg></html>`, svg(""), svg(`<path d="M0 0h9">`), svg(`<g><path d="M0 0h9"/></svg>`), svg(`<path d="M0 0h9"/>`) + `<script>1</script>`, svg(`<path d="M0 0h9"/>`) + svg(`<path d="M0 0h9"/>`),
      `<!DOCTYPE svg [<!ENTITY a "b">]>${svg(`<path d="M0 0h9"/>`)}`, svg(`<path d="M0 0h9"/>`, ""), svg(`<path d="M0 0h9"/>`, 'viewBox="0 0 0 0"'),
      svg(`<path d="M0 0h9"/><image href="data:image/png;base64,AAAA"/>`), svg(`<path d="M0 0h9"/><foreignObject><div/></foreignObject>`),
      svg(`<path d="M0 0h9"/><style>@import "https://example.com/x.css";</style>`), svg(`<path d="M0 0h9"/><style>path{fill:url(//example.com/x)}</style>`), svg(`<path d="M0 0h9"/><style><![CDATA[</style><script>1</script>]]></style>`),
      svg(`<path d="M0 0h9"/>`.repeat(4_000)), svg(`${"<g>".repeat(100)}<path d="M0 0h9"/>${"</g>".repeat(100)}`),
      svg(`<path d="M0 0h9" stroke-dasharray="0.0001"/>`), svg(`<path d="M0 0h9" style="stroke-dasharray:1 2"/>`), svg(`<style>path{stroke-dasharray:1}</style><path d="M0 0h9"/>`),
      svg(`<style>.a{fill:red</style><path d="M0 0h9"/>`), svg(`<style>.a{fill:red}}</style><path d="M0 0h9"/>`), svg(`<style>.a/**/{fill:red}</style><path d="M0 0h9"/>`), svg(`<style>@keyframes a{to{fill:red}}</style><path d="M0 0h9"/>`),
    ]) expect([bad.slice(0, 80), cleanSvg(bad)]).toEqual([bad.slice(0, 80), null]);
  });

  test("isn't used when its copies would be a lot to draw", () => {
    const path = `<path d="M0 0h9"/>`;
    /** Each step has three of the one before it. */
    const steps = (many: number, step: (i: number) => string) => svg(`<defs>${Array.from({ length: many }, (_, i) => step(i)).join("")}</defs>${step(many)}${path}`);
    const three = (one: string) => one.repeat(3);
    const kinds: [string, (i: number) => string][] = [
      ["copies", (i) => `<g id="a${i}">${i ? three(`<use href="#a${i - 1}"/>`) : path}</g>`],
      ["copies of the older kind", (i) => `<symbol id="a${i}">${i ? three(`<use xlink:href="#a${i - 1}"/>`) : path}</symbol>`],
      ["clips", (i) => `<clipPath id="a${i}">${i ? three(`<path clip-path="url(#a${i - 1})" d="M0 0h9"/>`) : path}</clipPath>`],
      ["masks", (i) => `<mask id="a${i}">${i ? three(`<path style="mask: url('#a${i - 1}')" d="M0 0h9"/>`) : path}</mask>`],
      ["masks from a style", (i) => `<style>.b${i},.c{mask:url(#a${i})}</style><mask id="a${i}">${i ? three(`<path class="x b${i - 1}" d="M0 0h9"/>`) : path}</mask>`],
      ["two with one name", (i) => `<g id="a${i}">${i ? three(`<use href="#a${i - 1}"/>`) : path}</g><g id="a${i}"/>`],
    ];
    for (const [kind, step] of kinds) expect([kind, ...[1, 3, 12].map((many) => cleanSvg(steps(many, step)) !== null)]).toEqual([kind, true, true, false]);
    for (const [bad, why] of [
      [`<g id="a">${path}<use href="#a"/></g>`, "itself"], [`<g id="a">${path}<use href="#b"/></g><g id="b"><use href="#a"/></g>`, "each other"],
      [`<path id="a" d="${"M0 0h9".repeat(2_000)}"/>${`<use href="#a"/>`.repeat(100)}`, "a long one"], [`<style>path{clip-path:url(#a)}</style><clipPath id="a"/>${path}`, "anybody's guess"],
    ]) expect([why, cleanSvg(svg(bad!))]).toEqual([why, null]);
    // As they come out of the programs people draw with
    for (const [fine, from] of [
      [`<path id="a" d="M0 0h9"/>${`<use href="#a"/>`.repeat(60)}`, "a pattern"],
      [`<defs><path id="path-1" d="M0 0h9"/></defs><mask id="mask-2" fill="white"><use xlink:href="#path-1"/></mask><use fill="#D8D8D8" xlink:href="#path-1"/><g mask="url(#mask-2)">${path}</g>`, "Sketch"],
      [`<g clip-path="url(#clip0_1:2)"><path d="M0 0h9" fill="url(#paint0_1:2)"/></g><defs><linearGradient id="paint0_1:2"><stop stop-color="#FF0"/></linearGradient><clipPath id="clip0_1:2"><rect width="24" height="24" fill="white"/></clipPath></defs>`, "Figma"],
      [`<defs><style>.cls-1{fill:none;}.cls-2{clip-path:url(#clip-path);}</style><clipPath id="clip-path"><rect class="cls-1" width="24" height="24"/></clipPath></defs><g class="cls-2">${path}</g>`, "Illustrator"],
    ]) expect([from, cleanSvg(svg(fine!, 'id="Layer_1" viewBox="0 0 24 24"')) !== null]).toEqual([from, true]);
  });

  test("isn't used when its letters would be a lot to draw", () => {
    const text = (letters: string, copies = 0) => cleanSvg(svg(`<text id="a" y="9">${letters}</text>${`<use href="#a"/>`.repeat(copies)}`)) !== null;
    expect([2_990, 3_000].map((many) => text("a".repeat(many)))).toEqual([true, false]);
    expect([25, 30].map((copies) => text("a".repeat(100), copies))).toEqual([true, false]);
    // Each in a place of its own, and drawn from right to left
    expect(cleanSvg(svg(`<text id="a" x="${"1 ".repeat(10_000)}" y="9" font-size="30" stroke="red">${"\u05d0a".repeat(5_000)}</text>${`<use href="#a"/>`.repeat(18)}`))).toBeNull();
    // A name in letters, with a shadow
    expect(text("Acme Shop", 2)).toBe(true);
  });

  test("isn't used when all its styles times all its parts are too many", () => {
    const styled = (rules: number, parts: number) => cleanSvg(svg(`<style>${".b *,.c *{fill:red}".repeat(rules / 2)}</style><path d="M0 0h9"/>${"<g/>".repeat(parts)}`)) !== null;
    // With six more: the picture, its end, the style with its words and end, and the path
    expect([294, 295].map((parts) => styled(1_000, parts))).toEqual([true, false]);
    expect([styled(100, 2_900), styled(1_400, 200), styled(1_400, 2_900)]).toEqual([true, true, false]);
  });

  test("isn't used when its styles say too much about its parts", () => {
    const shape = `<path class="b" d="M0 0h9"/>`;
    const styled = (picks: string[], looks: string, inside = shape) => cleanSvg(svg(`<style>${picks.join(",")}{${looks}}</style>${inside}`)) !== null;
    const classes = (many: number) => Array.from({ length: many }, (_, i) => `.a${i}`);
    // Nothing has these classes, so it is only about how many there are
    expect([60, 61].map((many) => styled(classes(many), "mask:url(#b);".repeat(50)))).toEqual([true, false]);
    expect([3_000, 3_001].map((many) => styled(classes(many), "fill:red"))).toEqual([true, false]);
    const sheets = (many: number) => cleanSvg(svg(`<style>${classes(100)}{${"mask:url(#b);".repeat(10)}}</style>`.repeat(many) + shape)) !== null;
    expect([3, 4].map(sheets)).toEqual([true, false]);
    // One name over and over, there and on a shape
    const began = performance.now();
    expect(styled(Array(1_000).fill(".a"), "mask:url(#b);".repeat(1_000), `<path class="${"a ".repeat(10)}" d="M0 0h9"/>`)).toBe(false);
    expect(performance.now() - began).toBeLessThan(50);
    expect(styled([".b"], "mask:url(#b)", `<path class="${"b ".repeat(5_000)}" d="M0 0h9"/>`)).toBe(true);
  });

  test("has only styles that say how it looks", () => {
    const made = 'viewBox="0 0 24 24" width="108" height="108"';
    const shape = `<path class="a" d="M0 0h9"/>`;
    for (const [bad, left] of [
      [`.a { fill: #000; } @media (prefers-color-scheme: dark) { .a { fill: #FFF; } :root { filter: invert(1) } }`, `.a{fill:#000}@media (max-width: 0){.a{fill:#FFF}:root{}}`],
      [`.a{animation:x 1s infinite;filter:blur(9px);d:path("M0 0h9");--b:url(#c);font-family:"Open Sans",serif;fill:rgb(0 0 0 / 50%)}`, `.a{font-family:Open Sans,serif;fill:rgb(0 0 0 / 50%)}`],
      [`.a{font-family:"a}.b{clip-path:url(#c)}`, `.a{font-family:a}.b{clip-path:url(#c)}`],
      [`.a{fill:rgb(0;stroke:red}`, `.a{stroke:red}`],
      [`.a{clip-path:inherit;mask:var(--b);mask:url(#%61)}`, `.a{}`],
    ]) expect(cleanSvg(svg(`<style>${bad}</style>${shape}`))?.svg).toBe(svg(`<style>${left}</style>${shape}`, made));
    expect(cleanSvg(svg(`<path d="M0 0h9" style="fill:u'rl(https://example.com/x);stroke:/'*"/>`))?.svg).toBe(svg(`<path d="M0 0h9"/>`, made));
  });

  test("is read quickly, however it is written", () => {
    const began = performance.now();
    const long = 120_000;
    const path = `<path d="M0 0h9"/>`;
    for (const slow of [
      `<path stroke-dasharray="${" ".repeat(long)}x"/>`, `<path style="${":".repeat(long)}"/>`, `<path transform="${"(".repeat(long)}"/>`, `<path fill="${"url(#a".repeat(long / 6)}"/>`, `<path d="m0 0h1${" ".repeat(long)}x"/>`, `<path d="m0 0h${"1".repeat(long)}"/>`,
      `<style>a${" ".repeat(long)}!{fill:red}</style>`, `<style>a${"> ".repeat(long / 2)}{fill:red}</style>`, `<style>.a{fill:${"(a".repeat(long / 2)}}</style>`, `<style>${"{".repeat(long)}</style>`, `<style>@media ${"(a)".repeat(long / 3)}!{}</style>`,
      `<style>prefers-color-scheme${" ".repeat(long)}</style>`, `<style>${".a{clip-path:url(#a)}".repeat(1_400)}</style>${`<g class="a"/>`.repeat(1_400)}`,
    ]) cleanSvg(svg(slow + path));
    cleanSvg(svg(`<path ${'a="1" '.repeat(20_000)}<`));
    cleanSvg(`<svg ${" ".repeat(100_000)}`);
    cleanSvg("<!--".repeat(20_000));
    expect(performance.now() - began).toBeLessThan(1_000);
  });
});

describe("the board", () => {
  const icon = { name: "bird", color: "sky" };
  function board(projects: { id: string; title: string; workspaceRoot: string; icon?: typeof icon | null }[], host = "studio") {
    const b = start();
    b.hub.syncT3Node({ host, t3Url: null, relayUrl: host === "studio" ? null : `http://${host}`, projects, workflowQuestions: [], threads: [] });
    const state = async (at = b.base, headers = {}) => (await b.http("GET", `${at}/api/state`, undefined, headers)).json as BoardState;
    /** What the board's own page gets. */
    const logos = async (at = b.base, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) => (await state(at, headers)).nodes.flatMap((n) => n.projects).map((p) => p.logo);
    return { ...b, logos };
  }

  test("shows it for a project on its own computer, and serves it so that it can do nothing", async () => {
    const root = project({ "icon.svg": svg(`<path fill="#1e5ae6" d="M4 4h9z"/>`) });
    const projects = [{ id: "a", title: "shop", workspaceRoot: root }, { id: "b", title: "docs", workspaceRoot: project({ "logo.png": full(BLUE) }), icon }];
    const b = board(projects);
    expect(await b.logos()).toEqual([undefined, undefined]);
    await b.hub.logos.look(projects);
    // The one with an icon from T3 needs none
    const [logo, other] = await b.logos();
    expect([logo, other]).toEqual([{ id: expect.stringMatching(/^logo_[a-f0-9]{20}$/), size: 0.6, shade: null, plain: false }, undefined]);
    const res = await fetch(`${b.base}/api/logos/${logo!.id}`);
    expect([res.status, res.headers.get("content-type"), res.headers.get("x-content-type-options")]).toEqual([200, "image/svg+xml", "nosniff"]);
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox, frame-ancestors 'none'");
    expect(await b.logos(b.work)).not.toContainEqual(expect.anything());
    // An agent has no use for it
    expect(await b.logos(b.base, {})).toEqual([undefined, undefined]);
    expect((await fetch(`${b.work}/api/logos/${logo!.id}`)).status).toBe(404);
    expect((await fetch(`${b.base}/api/logos/logo_${"0".repeat(20)}`)).status).toBe(404);
  });

  test("doesn't look in a folder another computer says it has", async () => {
    const projects = [{ id: "a", title: "shop", workspaceRoot: project({ "logo.png": full(BLUE) }) }];
    const b = board(projects, "laptop");
    await b.hub.logos.look(projects);
    expect(await b.logos()).toEqual([undefined]);
  });

  test("looks once in a while, and says so only when something changed", async () => {
    let changes = 0;
    const asked: string[] = [];
    let id = "logo_1";
    const logos = new Logos(() => changes++, async (root) => {
      asked.push(root);
      if (root === "/broken") throw new Error("no");
      return root === "/a" ? { id, size: 1, shade: null, plain: false, mime: "image/png", bytes: new Uint8Array(), file: "" } : null;
    });
    const all = ["/a", "/a", "/b", "/broken"].map((workspaceRoot) => ({ workspaceRoot }));
    const now = 1_000_000;
    await Promise.all([logos.look(all, now), logos.look(all, now)]);
    await logos.look(all, now + 60_000);
    expect([asked, changes]).toEqual([["/a", "/b", "/broken"], 1]);
    await logos.look(all, now + 7 * 3_600_000);
    expect([asked.length, changes]).toEqual([6, 1]);
    id = "logo_2";
    await logos.look([...all, { workspaceRoot: "/new" }], now + 14 * 3_600_000);
    expect([asked.at(-1), changes, logos.of("/a")?.id]).toEqual(["/new", 2, "logo_2"]);
  });
});

test("logos that can't be shown leave the board as it was", async () => {
  const seen: unknown[] = [];
  const note = (err: unknown) => void seen.push(err);
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  process.on("unhandledRejection", note);
  let id = 1;
  const logos = new Logos(
    () => {
      throw new Error("the disk is full");
    },
    async () => ({ id: `logo_${id++}`, size: 1, shade: null, plain: false, mime: "image/png", bytes: new Uint8Array(), file: "" })
  );
  await logos.look([{ workspaceRoot: "/a" }], 1);
  for (let i = 0; i < 3; i++) await new Promise((next) => setImmediate(next));
  // And it still looks again
  await logos.look([{ workspaceRoot: "/b" }], 2);
  process.off("unhandledRejection", note);
  quiet.mockRestore();
  expect([seen, logos.of("/a")?.id, logos.of("/b")?.id]).toEqual([[], "logo_1", "logo_2"]);
});

test("a project looks the same on a card and in the feed: its icon from T3, else its logo, else its letter", () => {
  const logo = { id: "logo_1", size: 0.6, shade: null, plain: false };
  const draw = (name: string) =>
    renderToString(
      createElement(ProjectIconsContext, { value: new Map([["shop", { name: "store", color: "sky" }]]) },
        createElement(ProjectLogosContext, { value: new Map([["shop", logo], ["docs", logo]]) }, createElement(ProjectAvatar, { name }))
      )
    );
  expect(draw("Shop")).toContain("/api/icons/store.svg");
  expect(draw("Shop")).not.toContain("logo_1");
  expect(draw("Docs")).toContain('src="/api/logos/logo_1"');
  expect(draw("ops")).toContain("--hue");
  // One component draws all of them
  const web = path.join(import.meta.dir, "../src/web/components");
  for (const file of ["NeedsYou.tsx", "UndeliveredAnswers.tsx", "Row.tsx"]) {
    expect([file, readFileSync(path.join(web, file), "utf8").includes("<ProjectAvatar name=")]).toEqual([file, true]);
  }
});
