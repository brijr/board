/** "Is this you?" and "Allow this?" are cards like any other. None may get between a finger and what it is about to tap. */
import { expect, spyOn, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import type { ChangeAsk, DeviceAsk } from "../src/shared/devices";
import { type Confirm, confirmsFrom, inOrder, type Question } from "../src/web/cards";
import { sayHello, Visit } from "../src/web/confirms";
import { fit, NEW_STACK, show, turn, under } from "../src/web/stack";

// How the page moves is worked out as it loads, which takes a browser
Object.assign(globalThis, { CSS: { supports: () => false } });
const { ConfirmCard } = await import("../src/web/components/ConfirmCard");

const until = (minute: number) => `2026-06-10T10:0${minute}:00.000Z`;
const device: DeviceAsk = { id: "d", from: "Safari on studio", numbers: [12, 47, 83], until: until(3) };
const change: ChangeAsk = { id: "c", from: "Chrome on laptop", what: "Always yes to merges in “shop”", until: until(5) };
const questions = ["post:1", "post:2"].map((id) => ({ id }) as Question);
const ids = (confirms: Confirm[], listed = false, first: string[] = []) => inOrder(questions, confirms, listed, first).map((c) => c.id);

test("one that comes while you are at a question is next, and that question stays on top", () => {
  const before = fit(NEW_STACK, ids([]));
  expect(before.top).toBe("post:1");
  const now = ids(confirmsFrom([device, change]));
  const stack = fit(before, now);
  expect([stack.top, ...under(stack, now)]).toEqual(["post:1", "confirm:c", "confirm:d", "post:2"]);
  expect(turn(stack, now, 1).top).toBe("confirm:c");
  // However many an agent makes, and as often as it likes
  let kept = stack;
  for (let i = 0; i < 20; i++) kept = fit(kept, ids(confirmsFrom([{ ...device, id: `d${i}`, until: until(i % 9) }])));
  expect(kept.top).toBe("post:1");
  // Its alert goes straight to it, and what you were at comes right after
  const opened = fit(show(stack, "confirm:d"), now);
  expect(opened.top).toBe("confirm:d");
  expect(fit(opened, ids([])).top).toBe("post:1");
});

test("a tap in the first half second was meant for the card before it, and does nothing", () => {
  let now = 1000;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const taps = (ask: Confirm["ask"]) => {
    const said: unknown[] = [];
    const buttons: Array<(e: unknown) => void> = [];
    const find = (at: unknown): void => {
      if (Array.isArray(at)) return at.forEach(find);
      const props = (at as { props?: { onClick?: (e: unknown) => void; children?: unknown } } | null)?.props;
      if (props?.onClick) buttons.push(props.onClick);
      if (props) find(props.children);
    };
    // Called inside another one, which gives its buttons as they are
    const Around = () => (find(ConfirmCard({ ask, up: true, onAnswer: (_, what) => said.push(what), onSight: () => {} })), null);
    renderToString(createElement(Around));
    now += 500;
    for (const tap of buttons) tap({});
    expect(said).toEqual([]);
    now += 1;
    for (const tap of buttons) tap({});
    return said;
  };
  try {
    expect(taps(device)).toEqual([12, 47, 83, null]);
    expect(taps(change)).toEqual([true, false]);
  } finally {
    clock.mockRestore();
  }
});

test("in a list it goes last, where it pushes nothing away, unless you had only just come", () => {
  const confirms = confirmsFrom([device, change]);
  expect(ids(confirms, true)).toEqual(["post:1", "post:2", "confirm:c", "confirm:d"]);
  expect(ids(confirms, true, ["confirm:d"])).toEqual(["confirm:d", "post:1", "post:2", "confirm:c"]);
});

test("it goes on top by itself only in the first moment, before you touched anything, and only once", () => {
  const visit = new Visit();
  // The page only has what was saved from last time
  expect(visit.first(["a"], 0)).toEqual([]);
  visit.loaded(100);
  expect(visit.first(["a", "b"], 400)).toEqual(["b"]);
  expect(visit.first(["a", "b"], 500)).toEqual([]);
  expect(visit.first(["c"], 1200)).toEqual([]);
  // One that had its chance doesn't jump up when you come back
  visit.came(9000);
  expect(visit.first(["a", "b", "c", "d"], 9100)).toEqual(["d"]);
  visit.busy();
  expect(visit.first(["e"], 9200)).toEqual([]);

  // You were already at a card that was saved from last time
  const other = new Visit();
  other.busy();
  other.loaded(100);
  expect(other.first(["a"], 150)).toEqual([]);
});

test("a page that opens asks about devices once, so that opening it is enough for a phone to count", () => {
  let asked = 0;
  const hello = sayHello(() => asked++);
  // Not from what was saved, which says nothing about whether Board hears it
  hello(false, false);
  expect(asked).toBe(0);
  hello(true, false);
  expect(asked).toBe(1);
  for (const [live, asks] of [[true, true], [false, false], [true, false]] as const) hello(live, asks);
  expect(asked).toBe(1);
  // While something waits, the page asks for that anyway
  const other = sayHello(() => asked++);
  other(true, true);
  other(true, false);
  expect(asked).toBe(1);
});

test("the cards say who asks and what for, recommend nothing, and no key answers them", () => {
  const card = (ask: Confirm["ask"]) => renderToString(createElement(ConfirmCard, { ask, up: true, onAnswer: () => {}, onSight: () => {} }));
  const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const [you, allow] = [card(device), card(change)];
  expect(words(you)).toBe("Board Needs you Is this you? Safari on studio wants to count as you. If you started that, tap the number it shows. 12 47 83 None of these");
  expect(words(allow)).toBe("Board Needs you Allow this? Always yes to merges in “shop” Asked for in Chrome on laptop . If that wasn’t you, tap No. Allow No");
  for (const html of [you, allow]) {
    expect(html).not.toContain("data-choice");
    expect(html).not.toContain("Recommended");
    expect(html).not.toContain('role="dialog"');
  }
});
