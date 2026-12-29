import { expect, test } from "bun:test";
import {
  type Box,
  NORMAL,
  firm,
  firmScale,
  glide,
  inPlace,
  mostScale,
  restingPlaces,
  settled,
  soft,
  softScale,
  tapScale,
  zoomAt,
} from "../src/web/zoom";

const PHONE: Box = { left: 0, top: 0, width: 390, height: 844 };
const SMALL: Box = { left: 0, top: 0, width: 320, height: 568 };
const LAPTOP: Box = { left: 0, top: 0, width: 1280, height: 800 };

/** Where the viewer puts a picture at its normal size, clear of the buttons above and as much below. */
function normally(image: { width: number; height: number }, screen: Box): Box {
  const beside = screen.width >= 640 ? 64 : 8;
  const by = Math.min(1, (screen.width - 2 * beside) / image.width, (screen.height - 128) / image.height);
  const [width, height] = [image.width * by, image.height * by];
  return { left: screen.left + (screen.width - width) / 2, top: screen.top + (screen.height - height) / 2, width, height };
}

const PICTURES = {
  desktop: { width: 2880, height: 1800 },
  phone: { width: 1170, height: 2532 },
  page: { width: 1170, height: 12000 },
  narrowPage: { width: 390, height: 4000 },
  strip: { width: 6000, height: 800 },
  icon: { width: 200, height: 200 },
};
const each = [PHONE, SMALL, LAPTOP].flatMap((screen) =>
  Object.values(PICTURES).map((image) => ({ screen, image, normal: normally(image, screen) }))
);

test("a double tap on a phone fills the screen, so you read a tall picture down and a wide one across", () => {
  const shown = (image: { width: number; height: number }, screen: Box) => {
    const normal = normally(image, screen);
    const by = tapScale(image, normal, screen);
    return { by, width: normal.width * by, height: normal.height * by };
  };
  for (const screen of [PHONE, SMALL]) {
    expect(shown(PICTURES.page, screen).width).toBeCloseTo(screen.width);
    expect(shown(PICTURES.narrowPage, screen).width).toBeCloseTo(screen.width);
    expect(shown(PICTURES.desktop, screen).height).toBeCloseTo(screen.height);
  }
  // A screenshot of a phone all but fills it to begin with
  expect(shown(PICTURES.phone, PHONE).by).toBe(2.5);
  // One of 1280 wide would have to be larger than it is
  expect(shown({ width: 1280, height: 800 }, PHONE).width).toBeCloseTo(1280);
  expect(shown(PICTURES.icon, PHONE).by).toBe(2.5);
  expect(shown(PICTURES.desktop, LAPTOP).by).toBe(2.5);
});

test("the spot you zoom in on stays where it is, and goes along with two fingers", () => {
  const view = { scale: 1.7, x: -40, y: 25 };
  const on = (v: typeof view, p: { x: number; y: number }) => ({ x: (p.x - v.x) / v.scale, y: (p.y - v.y) / v.scale });
  const from = { x: 120, y: 300 };
  const to = { x: 90, y: 333 };
  const next = zoomAt(view, 4.2, from, to);
  expect(on(next, to).x).toBeCloseTo(on(view, from).x);
  expect(on(next, to).y).toBeCloseTo(on(view, from).y);
  expect(zoomAt(view, view.scale, from)).toEqual(view);
});

test("at rest there is never a gap beside a picture that could fill it, and a small one is in the middle", () => {
  for (const { screen, image, normal } of each) {
    const most = mostScale(tapScale(image, normal, screen));
    for (const scale of [0.5, 1, 1.05, 1.5, 2.5, most / 2, most, most * 1.9]) {
      for (const [x, y] of [[0, 0], [9999, 9999], [-9999, -9999], [-300, 40]] as const) {
        const view = settled({ scale, x, y }, most, { x: 10, y: 10 }, normal, screen);
        expect(view.scale).toBeGreaterThanOrEqual(1);
        expect(view.scale).toBeLessThanOrEqual(most);
        for (const [start, length, near, size] of [
          [screen.left, screen.width, normal.left + view.x, normal.width * view.scale],
          [screen.top, screen.height, normal.top + view.y, normal.height * view.scale],
        ] as const) {
          if (size > length) {
            expect(near).toBeLessThanOrEqual(start + 1e-6);
            expect(near + size).toBeGreaterThanOrEqual(start + length - 1e-6);
          } else {
            expect(near + size / 2).toBeCloseTo(start + length / 2);
          }
        }
      }
    }
  }
});

test("a picture fits exactly where it belongs at normal size, and hardly zoomed in counts as that", () => {
  for (const { screen, image, normal } of each) {
    const most = mostScale(tapScale(image, normal, screen));
    expect(settled({ scale: 1.08, x: -7, y: 12 }, most, { x: 0, y: 0 }, normal, screen)).toEqual(NORMAL);
    expect(settled({ scale: 0.6, x: 50, y: 90 }, most, { x: 0, y: 0 }, normal, screen)).toEqual(NORMAL);
    expect(inPlace({ scale: 1, x: 3, y: 3 }, normal, screen)).toEqual(NORMAL);
  }
});

test("the clock and the corners of a phone don't cover the ends of a picture at rest", () => {
  const image = PICTURES.page;
  const normal = normally(image, PHONE);
  const clear: Box = { left: 0, top: 59, width: 390, height: 844 - 59 - 34 };
  const { x, y } = restingPlaces(tapScale(image, normal, clear), normal, clear);
  expect(normal.top + y[1]).toBeCloseTo(59);
  expect(normal.top + y[0] + 4000).toBeCloseTo(844 - 34);
  // As wide as the screen, so there is no sideways
  expect(x[0]).toBeCloseTo(x[1]);
  // It gets there without a jump as it grows past what it has
  const tall = (scale: number) => restingPlaces(scale, normal, clear).y;
  const fits = clear.height / normal.height;
  expect(tall(fits - 1e-9)[0]).toBeCloseTo(tall(fits + 1e-9)[0], 3);
});

test("past an edge it follows less and less, and goes on from there when you take hold of it again", () => {
  const range = [-100, 50] as const;
  expect(soft(-20, range, 390)).toBe(-20);
  const [near, far, beyond] = [60, 150, 100000].map((at) => soft(at, range, 390)) as [number, number, number];
  expect(near).toBeGreaterThan(50);
  expect(near).toBeLessThan(60);
  expect(far - near).toBeLessThan(90);
  expect(beyond).toBeLessThan(50 + 390);
  for (const at of [-700, -101, 0, 51, 480]) expect(firm(soft(at, range, 390), range, 390)).toBeCloseTo(at);
});

test("a pinch can go a little past either limit", () => {
  expect(softScale(3, 5)).toBeCloseTo(3);
  expect(softScale(0.5, 5)).toBeLessThan(1);
  expect(softScale(0.01, 5)).toBeGreaterThan(0.5);
  expect(softScale(8, 5)).toBeGreaterThan(5);
  expect(softScale(1000, 5)).toBeLessThan(10);
  for (const scale of [0.4, 0.9, 1, 4, 7, 20]) expect(firmScale(softScale(scale, 5), 5)).toBeCloseTo(scale);
});

test("a flick slows down like a page, and always ends where the picture belongs", () => {
  const range = [-3000, 0] as const;
  const end = (from: number, speed: number, within: readonly [number, number] = range) => {
    const g = glide(from, speed, within);
    return g.at(g.lasts);
  };
  expect(end(-1000, 0)).toBe(-1000);
  expect(end(-1000, -1)).toBeCloseTo(-1490, -1);
  for (const from of [-3200, -3000, -2990, -1500, -1, 0, 80]) {
    for (const speed of [-8, -2, -0.3, 0, 0.3, 2, 8]) {
      expect(end(from, speed)).toBeGreaterThanOrEqual(-3000.3);
      expect(end(from, speed)).toBeLessThanOrEqual(0.3);
    }
  }
  // Let go of past an edge, it is back in under 300 ms
  const back = glide(80, 0, range);
  expect(back.at(back.lasts)).toBe(0);
  expect(back.lasts).toBeLessThan(300);
  // It goes a little past the end it is thrown at
  const thrown = glide(-200, 3, range);
  const most = Math.max(...Array.from({ length: 200 }, (_, i) => thrown.at((i * thrown.lasts) / 200)));
  expect(most).toBeGreaterThan(5);
  expect(most).toBeLessThan(80);
});

test("a flick never jumps, whichever edges it meets", () => {
  for (const range of [[-3000, 0], [-40, 0], [0, 0]] as const) {
    for (const from of [range[0] - 90, range[0], (range[0] + range[1]) / 2, range[1], range[1] + 90]) {
      for (const speed of [-8, -1, 0, 1, 8]) {
        const g = glide(from, speed, range);
        expect(Number.isFinite(g.lasts)).toBe(true);
        expect(g.at(0)).toBeCloseTo(from);
        for (let t = 0; t < g.lasts; t += 4) expect(Math.abs(g.at(t + 4) - g.at(t))).toBeLessThan(45);
      }
    }
  }
});
