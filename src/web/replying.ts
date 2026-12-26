/**
 * How a card lets you write an answer: in a box on it, or with something to tap that opens one.
 * On a phone that is written over the keyboard, so nothing on the card moves or grows. `field` looks
 * like the box, for a card with nothing else to tap.
 */
export type Writes = "box" | "field" | "button";

export interface Writable {
  /** It has answers to tap, which come first. */
  taps: boolean;
  /** Written over the keyboard. */
  sheet: boolean;
  /** You tapped Reply on it. */
  replying: boolean;
  /** Its details are open, where there is room for a box too. */
  details: boolean;
  draft: string;
}

export function writes({ taps, sheet, replying, details, draft }: Writable): Writes {
  if (sheet) return taps ? "button" : "field";
  return !taps || replying || details || draft ? "box" : "button";
}
