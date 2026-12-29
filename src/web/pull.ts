import type React from "react";

/** A drag that starts this close to a side of the screen is for iOS, which goes back and forward with it. */
const SCREEN_EDGE = 24;
/** How much of its width a card has to be pulled to the right to dismiss it. Turning one takes less, or just a flick. */
const DISMISS_AT = 0.45;
const DISMISS_MOST = 260;

/** Whether a drag from here is for the thing it starts in: a text box, or something that scrolls sideways itself. */
function hasOwnDrag(target: Element, root: Element): boolean {
  if (target.closest("input, textarea, select")) return true;
  for (let el: Element | null = target; el && el !== root; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

/** Whether a touch that starts here may move the card it is on. */
export function mayPull({ touches, target, currentTarget }: React.TouchEvent): boolean {
  if (touches.length !== 1 || hasOwnDrag(target as Element, currentTarget)) return false;
  const { clientX } = touches[0]!;
  return clientX >= SCREEN_EDGE && clientX <= innerWidth - SCREEN_EDGE;
}

/** What a touch that has moved this far is, once it has gone far enough to tell. */
export function pullOf(dx: number, dy: number): "sideways" | "other" | null {
  if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return null;
  return Math.abs(dx) >= Math.abs(dy) * 1.5 ? "sideways" : "other";
}

/** Whether letting go here dismisses a card. Only the way it has come counts, so neither a flick nor scrolling can. */
export const dismisses = (dx: number, dy: number, width: number): boolean =>
  dx >= Math.min(width * DISMISS_AT, DISMISS_MOST) && dx > Math.abs(dy);

/** Follows less the further you pull, where there is nothing to be had. */
export const resist = (pull: number) => (pull * 0.3) / (1 + Math.abs(pull));

/** The middle of what can be seen of a card, from its top. */
export function middleInSight({ top, bottom }: DOMRect): number {
  return (Math.max(0, top) + Math.min(innerHeight, bottom)) / 2 - top;
}
