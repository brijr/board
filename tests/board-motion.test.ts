import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { BoardMotion } from "../src/web/components/BoardMotion";

const styles = readFileSync(path.join(import.meta.dir, "../src/web/styles.css"), "utf8");

// No browser here: rows that only know where they are, and write down how they are moved.
const ROW = 44;
const DETAILS = 240;

type Frame = Record<string, string | number>;

let rows: Row[] = [];
let copies: Row[] = [];
let scroll = 0;
let still = false;

class Row {
  offsetParent = {};
  dataset: Record<string, string>;
  style: Record<string, string> = {};
  moves: Frame[] = [];
  open = false;
  isConnected = true;
  constructor(public id: string) {
    this.dataset = { motion: id };
  }
  get height() {
    return this.open ? ROW + DETAILS : ROW;
  }
  getBoundingClientRect() {
    const above = rows.slice(0, rows.indexOf(this)).reduce((sum, r) => sum + r.height, 0);
    return { top: 100 + above - scroll, left: 0, width: 600, height: this.height };
  }
  hasAttribute = (name: string) => name === "data-open" && this.open;
  closest = () => null;
  querySelectorAll = () => [];
  removeAttribute() {}
  setAttribute() {}
  remove() {}
  cloneNode() {
    return new Row(this.id);
  }
  getAnimations = () => [];
  animate([from]: Frame[]) {
    this.moves.push(from!);
    return { finished: new Promise(() => {}) };
  }
  /** Where the glides that were started put it at first, all together. */
  sent(what: "transform" | "--clip-bottom" | "--clip-top") {
    return this.moves.reduce((sum, m) => sum + (parseFloat(String(m[what] ?? 0).replace("translateY(", "")) || 0), 0);
  }
}

const page = {
  CSS: { supports: () => true },
  HTMLElement: Row,
  innerHeight: 900,
  matchMedia: () => ({ matches: still }),
  getComputedStyle: () => ({ transform: "none", opacity: "1" }),
  document: { activeElement: null, hidden: false, querySelector: () => null, body: { append: (copy: Row) => copies.push(copy) } },
  window: { scrollBy: ({ top }: { top: number }) => void (scroll = Math.max(0, scroll + top)) },
};
const was = new Map<string, PropertyDescriptor | undefined>();
let Motion: typeof BoardMotion;

beforeAll(async () => {
  for (const [name, value] of Object.entries({ ...page, scrollY: 0 })) {
    was.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, name === "scrollY" ? { configurable: true, get: () => scroll } : { configurable: true, writable: true, value });
  }
  Motion = (await import("../src/web/components/BoardMotion")).BoardMotion;
});

afterAll(() => {
  for (const [name, own] of was) {
    if (own) Object.defineProperty(globalThis, name, own);
    else delete (globalThis as Record<string, unknown>)[name];
  }
});

beforeEach(() => {
  rows = ["a", "b", "c", "d"].map((id) => new Row(id));
  copies = [];
  scroll = 0;
  still = false;
});

/** Runs changes the way a tap does. With `along`, what changed is kept above the board, so that renders too. */
function board(along: boolean) {
  const known = () => new Map(rows.map((r) => [r.id, r.id]));
  let props = { known: known(), scope: "", onMissed: () => {}, children: null };
  const motion = new Motion(props);
  Object.assign(motion, { root: { current: { querySelectorAll: () => rows } } });
  const { animate } = (motion.render() as unknown as { props: { value: { animate: (change: () => void) => void } } }).props.value;
  return (change: () => void) => {
    for (const r of rows) r.moves = [];
    animate(() => {
      if (!along) return change();
      const before = motion.getSnapshotBeforeUpdate();
      change();
      const prev = props;
      Object.assign(motion, { props: (props = { ...props, known: known() }) });
      motion.componentDidUpdate(prev, null, before);
    });
  };
}
const row = (id: string) => rows.find((r) => r.id === id)!;
const toggle = (...ids: string[]) => () => ids.forEach((id) => (row(id).open = !row(id).open));

for (const [who, along] of [["a row", false], ["the whole board", true]] as const) {
  test(`what you open starts from where everything was, when ${who} renders`, () => {
    const change = board(along);
    change(toggle("b"));
    expect(rows.map((r) => r.sent("transform"))).toEqual([0, 0, -DETAILS, -DETAILS]);
    // Of the open one its own line shows, and no more yet
    expect(row("b").height - row("b").sent("--clip-bottom")).toBe(ROW);

    change(toggle("b"));
    expect(rows.map((r) => r.sent("transform"))).toEqual([0, 0, DETAILS, DETAILS]);
    expect(copies).toHaveLength(1);
  });

  test(`closing takes back what was still to be uncovered, when ${who} renders`, () => {
    const change = board(along);
    change(toggle("b"));
    const left = row("b").sent("--clip-bottom");
    change(toggle("b"));
    expect(left + row("b").sent("--clip-bottom")).toBe(0);
  });

  test(`what you open stays where you tapped it as one above it closes, when ${who} renders`, () => {
    const change = board(along);
    change(toggle("a"));
    scroll = 300;
    const at = () => row("c").getBoundingClientRect().top;
    const tapped = at();
    change(toggle("a", "c"));
    expect(at()).toBe(tapped);
    expect(row("c").sent("transform")).toBe(0);
  });

  test(`nothing glides with less motion, when ${who} renders`, () => {
    still = true;
    const change = board(along);
    change(toggle("b"));
    change(toggle("b"));
    expect(rows.flatMap((r) => r.moves)).toEqual([]);
    expect(copies).toEqual([]);
  });
}

test("one that comes in along with your change slides in with the rows it pushes down, once", () => {
  const change = board(true);
  change(() => rows.unshift(new Row("new")));
  expect(rows.map((r) => r.sent("transform"))).toEqual([-ROW, -ROW, -ROW, -ROW, -ROW]);
  // What a row may paint past its edge while it is still is cut off too, or it would cover the end of the one above
  const PAST_EDGE = Number(/clip-path: inset\(calc\(var\(--clip-top\) - (\d+)px\)/.exec(styles)![1]);
  expect(row("new").sent("--clip-top") - PAST_EDGE).toBe(ROW);
});
