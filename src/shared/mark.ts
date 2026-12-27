/**
 * Board's logo is two dots next to each other. The first is always there, the second is a light that
 * says how things are. Everything that shows it draws it from here, except the widget on the iPhone,
 * which has the same drawing in ios/Widget/Mark.swift.
 */
export type Light = "connected" | "needs-you" | "no-connection";

/**
 * Whether the light turns amber while something needs an answer. Without it there is only green and
 * grey, in the logo and in the browser's tab. The widget has its own in ios/Widget/Mark.swift.
 */
export const SHOWS_NEEDS_YOU = true;

/** No connection comes first: what waits may have been answered since. */
export const lightFor = (hasConnection: boolean, waiting: number, showsNeedsYou = SHOWS_NEEDS_YOU): Light =>
  !hasConnection ? "no-connection" : showsNeedsYou && waiting > 0 ? "needs-you" : "connected";

/**
 * The same drawing three times, each in a square of its own size. The two small ones are for that many
 * pixels, where the edges have to fall between them. `hole` is how far the open light is open, and
 * `small` is the light without a connection.
 */
const DRAWINGS = {
  16: { dot: { x: 4, r: 3 }, light: { x: 12, r: 3, hole: 1.5, small: 2 } },
  20: { dot: { x: 5, r: 4 }, light: { x: 15, r: 4, hole: 2, small: 2.5 } },
  // The light is a little larger, since a color looks smaller than black
  32: { dot: { x: 7.875, r: 6 }, light: { x: 24, r: 6.125, hole: 3, small: 4 } },
} as const;

export type MarkSize = keyof typeof DRAWINGS;

export interface Circle {
  x: number;
  y: number;
  r: number;
  /** Radius of what is left open in the middle. */
  hole: number;
}

export function drawing(size: MarkSize, light: Light = "connected"): { dot: Circle; light: Circle } {
  const { dot, light: l } = DRAWINGS[size];
  const y = size / 2;
  return {
    dot: { x: dot.x, y, r: dot.r, hole: 0 },
    light: { x: l.x, y, r: light === "no-connection" ? l.small : l.r, hole: light === "needs-you" ? l.hole : 0 },
  };
}

/** On white and on black. The page has the same ones in styles.css. */
export const COLORS = {
  light: { dot: "#0A0A0A", connected: "#16A34A", "needs-you": "#CC8000", "no-connection": "#737373" },
  dark: { dot: "#FAFAFA", connected: "#3DBE6C", "needs-you": "#F0B13F", "no-connection": "#949494" },
} as const;

/** A line around the middle of the ring, so that one circle can turn into the next. */
export const asLine = ({ r, hole }: Circle) => ({ r: (r + hole) / 2, width: r - hole });

/** The icon in the browser's tab, which is black or white after the computer's own setting. */
export function tabIcon(light: Light = "connected"): string {
  const { dot, light: l } = drawing(16, light);
  const line = asLine(l);
  const shape = l.hole
    ? `<circle class="l" cx="${l.x}" cy="${l.y}" r="${line.r}" fill="none" stroke-width="${line.width}" />`
    : `<circle class="l" cx="${l.x}" cy="${l.y}" r="${l.r}" />`;
  const paint = l.hole ? "stroke" : "fill";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">
  <style>
    .d { fill: ${COLORS.light.dot}; }
    .l { ${paint}: ${COLORS.light[light]}; }
    @media (prefers-color-scheme: dark) {
      .d { fill: ${COLORS.dark.dot}; }
      .l { ${paint}: ${COLORS.dark[light]}; }
    }
  </style>
  <circle class="d" cx="${dot.x}" cy="${dot.y}" r="${dot.r}" />
  ${shape}
</svg>
`;
}
