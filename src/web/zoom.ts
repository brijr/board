import { solveSpring } from "@ui-sdk/react/gesture";

/** How a picture is shown: how many times its normal size, and how far its top left corner is from its normal place. */
export interface View {
  scale: number;
  x: number;
  y: number;
}

/** A place on the screen, from where the picture's top left corner normally is. */
export interface Point {
  x: number;
  y: number;
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The least and the most something can be once it is at rest. */
export type Range = readonly [min: number, max: number];

export const NORMAL: View = { scale: 1, x: 0, y: 0 };

/** What a double tap zooms at least. */
const TAP_LEAST = 2.5;
/** How much further than a double tap you can pinch. */
const FURTHER = 2;
/** Let go of below this, it goes back to normal, or it would look normal and not let you swipe. */
const NEARLY_NORMAL = 1.1;
/** How much of a drag is followed past an edge, at first. */
const GIVE = 0.55;
/** The same for a pinch past either limit, which never gets to half or twice the limit. */
const SCALE_ROOM = Math.LN2;
/** How quickly it slows down after a flick, in ms: the same as a page on an iPhone. */
const SLOWING = -1 / Math.log(0.998);
/** In px/ms, too slow to see. */
const STOPPED = 0.02;
/** How quickly it comes back from past an edge, in seconds. */
const BACK = 0.22;
const PULL = (2 * Math.PI) / (BACK * 1000);

export const clamp = (value: number, [min, max]: Range) => Math.min(max, Math.max(min, value));

/**
 * How far a double tap zooms in: until the picture fills the screen, both ways, though not past its
 * own size, and always at least 2.5 times. So you read a tall one down and a wide one across.
 */
export function tapScale(image: { width: number }, normal: Box, screen: Box): number {
  const fills = Math.max(screen.width / normal.width, screen.height / normal.height);
  return Math.max(TAP_LEAST, Math.min(fills, image.width / normal.width));
}

/** How far you can zoom in. */
export const mostScale = (tap: number): number => tap * FURTHER;

/** The view at another scale, with the spot of the picture that was at `from` now at `to`. */
export function zoomAt(view: View, scale: number, from: Point, to: Point = from): View {
  const by = scale / view.scale;
  return { scale, x: to.x - (from.x - view.x) * by, y: to.y - (from.y - view.y) * by };
}

/** Along one side of the screen: over it, a picture reaches both ends or goes past them. Under it, it stays in the middle. */
function along(normal: number, size: number, start: number, length: number, scale: number): Range {
  const now = size * scale;
  const end = start + length;
  if (now > length) return [end - now - normal, start - normal];
  const middle = clamp(normal + (size - now) / 2, [start, end - now]) - normal;
  return [middle, middle];
}

/** Where a picture of this scale can come to rest without leaving a gap. */
export const restingPlaces = (scale: number, normal: Box, screen: Box): { x: Range; y: Range } => ({
  x: along(normal.left, normal.width, screen.left, screen.width, scale),
  y: along(normal.top, normal.height, screen.top, screen.height, scale),
});

/** The view with no gap beside the picture. */
export function inPlace(view: View, normal: Box, screen: Box): View {
  if (view.scale === 1) return NORMAL;
  const { x, y } = restingPlaces(view.scale, normal, screen);
  return { scale: view.scale, x: clamp(view.x, x), y: clamp(view.y, y) };
}

/** Where a picture let go of like this comes to rest, within its limits, with what is at `about` staying there if it can. */
export function settled(view: View, most: number, about: Point, normal: Box, screen: Box): View {
  const scale = view.scale < NEARLY_NORMAL ? 1 : Math.min(most, view.scale);
  return inPlace(zoomAt(view, scale, about), normal, screen);
}

/** Follows less and less past either end. */
export function soft(value: number, range: Range, room: number): number {
  const end = clamp(value, range);
  const over = Math.abs(value - end);
  return end + Math.sign(value - end) * ((over * room * GIVE) / (room + GIVE * over));
}

/** What `soft` made this of, to go on from there when you take hold of it again. */
export function firm(shown: number, range: Range, room: number): number {
  const end = clamp(shown, range);
  // It never quite gets to the end of the room
  const over = Math.min(Math.abs(shown - end), room * 0.99);
  return end + Math.sign(shown - end) * ((over * room) / (GIVE * (room - over)));
}

const byScale = (how: typeof soft) => (scale: number, most: number) =>
  Math.exp(how(Math.log(scale), [0, Math.log(most)], SCALE_ROOM));
export const softScale = byScale(soft);
export const firmScale = byScale(firm);

/** Something on its way to where it stops by itself. */
export interface Glide {
  /** Where it is after `t` ms. */
  at: (t: number) => number;
  /** How many ms it takes. */
  lasts: number;
}

/**
 * One way of a picture that is let go of at `speed`, in px/ms. It slows down like a page does, comes
 * back if it gets past an end, and always stops within `range`.
 */
export function glide(from: number, speed: number, range: Range): Glide {
  const end = clamp(from, range);
  const over = from - end;

  if (over === 0) {
    const goes = speed * SLOWING;
    const stops = clamp(from + goes, range);
    if (stops === from + goes) {
      const lasts = SLOWING * Math.log(Math.max(1, Math.abs(speed) / STOPPED));
      return { at: (t) => from + goes * (1 - Math.exp(-Math.min(t, lasts) / SLOWING)), lasts };
    }
    const until = -SLOWING * Math.log(1 - (stops - from) / goes);
    if (until > 0) {
      const slowing = (t: number) => from + goes * (1 - Math.exp(-t / SLOWING));
      return then(slowing, until, back(stops, 0, speed * Math.exp(-until / SLOWING)));
    }
  }

  // Thrown back in from past the end, it goes on from there
  const toward = speed + PULL * over;
  if (over * toward < 0) {
    const until = -over / toward;
    return then(back(end, over, speed).at, until, glide(end, toward * Math.exp(-PULL * until), range));
  }
  return back(end, over, speed);
}

const then = (first: (t: number) => number, until: number, next: Glide): Glide => ({
  at: (t) => (t < until ? first(t) : next.at(t - until)),
  lasts: until + next.lasts,
});

/** Back to the end it got past. */
function back(end: number, over: number, speed: number): Glide {
  const spring = solveSpring(BACK, 1, over, speed);
  let lasts = 0;
  while (Math.abs(spring.position(lasts)) > 0.25 || Math.abs(spring.velocity(lasts)) > STOPPED) lasts += 8;
  return { at: (t) => (t < lasts ? end + spring.position(t) : end), lasts };
}
