/**
 * Board's logo is three equal dots, one on top of two. The one at the lower right is a light that says
 * how things are. Everything that shows it draws it from here, except the widget on the iPhone, which
 * has the same drawing in ios/Widget/Mark.swift.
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
 * The same drawing three times, each in a square of its own size, with the middle of each dot and the
 * light last. The two small ones are for that many pixels, where the edges have to fall between them.
 * `hole` is how far the open light is open, and `small` is the light without a connection.
 */
const DRAWINGS = {
  16: { r: 3, hole: 1.5, small: 2, at: [[8, 4], [4, 11], [12, 11]] },
  20: { r: 4, hole: 2, small: 2.5, at: [[10, 5], [5, 14], [15, 14]] },
  // In the artwork's own proportions
  32: { r: 6, hole: 3, small: 4, at: [[16, 9], [8, 23], [24, 23]] },
} as const;

export type MarkSize = keyof typeof DRAWINGS;

export interface Circle {
  x: number;
  y: number;
  r: number;
  /** Radius of what is left open in the middle. */
  hole: number;
}

/** With a connection the light is as large as the two dots. */
export function drawing(size: MarkSize, light: Light = "connected"): { dots: Circle[]; light: Circle } {
  const { r, hole, small, at } = DRAWINGS[size];
  const [top, left, right] = at.map(([x, y]): Circle => ({ x, y, r, hole: 0 })) as [Circle, Circle, Circle];
  return {
    dots: [top, left],
    light: { ...right, r: light === "no-connection" ? small : r, hole: light === "needs-you" ? hole : 0 },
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
  const { dots, light: l } = drawing(16, light);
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
  ${dots.map((dot) => `<circle class="d" cx="${dot.x}" cy="${dot.y}" r="${dot.r}" />`).join("\n  ")}
  ${shape}
</svg>
`;
}
