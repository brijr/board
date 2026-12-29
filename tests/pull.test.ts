import { expect, test } from "bun:test";
import { dismisses, pullOf } from "../src/web/pull";

/** How wide a card is on a small phone, on most, and in a wide window. */
const WIDTHS = [296, 366, 640];

test("a card is dismissed by pulling it nearly half its width to the right, and by nothing less", () => {
  for (const width of WIDTHS) {
    const enough = Math.min(260, Math.ceil(width * 0.45));
    expect(dismisses(enough, 0, width)).toBe(true);
    // Turning a card takes a third of the screen at most
    expect(dismisses(enough - 1, 0, width)).toBe(false);
    expect(enough).toBeGreaterThan((width + 24) * 0.35);
    // The other way is the next card
    expect(dismisses(-width, 0, width)).toBe(false);
  }
});

test("scrolling never dismisses, also when it started out sideways", () => {
  expect(pullOf(6, 7)).toBeNull();
  expect(pullOf(5, 12)).toBe("other");
  expect(pullOf(10, 8)).toBe("other");
  expect(pullOf(-12, 3)).toBe("sideways");
  for (const dy of [250, -250]) {
    expect(dismisses(220, dy, 366)).toBe(false);
    expect(dismisses(220, dy / 5, 366)).toBe(true);
  }
});
