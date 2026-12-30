import { expect, test } from "bun:test";
import { readMarkdown, wordsOf } from "../src/shared/markdown";
import { columnOf, staysWhole } from "../src/web/columns";

const NUMBERS = `| What | Amount | Status |
|---|---:|---|
| Tickets sold at the door | $18,240.00 | Counted |
| Tickets sold online (three shops together) | $41,905.50 | Counted |
| Stock (paper $412.30 + ink $9,118.65) | $9,530.95 | Two receipts missing |
| Repairs and parts for both vans (2 invoices) | $3,077.10 | Waiting on the bank |
| Left over from last year | $0 (about $3,400 under plan) | Ask Sam |
| Rent | $12,000.00 | Counted |
| Insurance | $1,944.00 | Counted |
| What is left | **$33,593.45** | **Check** |`;

function columnsIn(markdown: string): string[][] {
  const table = readMarkdown(markdown)[0]!;
  if (table.kind !== "table") throw new Error("Not a table");
  return table.align.map((_, c) => table.rows.map((row) => wordsOf(row[c]!)));
}

test("one long cell doesn't make its column wide", () => {
  const [what, amount, status] = columnsIn(NUMBERS);
  expect(columnOf(what!)).toEqual({ longest: 44, most: "text", breaks: false });
  expect(columnOf(amount!)).toEqual({ longest: 28, most: "short", breaks: false });
  expect(columnOf(status!)).toEqual({ longest: 20, most: "short", breaks: false });
  // It is the one that wraps
  expect(amount!.filter((cell) => !staysWhole(cell))).toEqual(["$0 (about $3,400 under plan)"]);
});

test("a column is what most of it is, unless one cell would be ever so many lines", () => {
  const text = "x ".repeat(20);
  expect(columnOf(["1", "2", text]).most).toBe("short");
  expect(columnOf(["1", text]).most).toBe("text");
  expect(columnOf(["1", "2", "3", "4", text, text]).most).toBe("text");
  expect(columnOf(["1", "2", "3", text.repeat(3)]).most).toBe("text");
  expect(columnOf(["1", text.repeat(3), text.repeat(3)]).most).toBe("long");
  expect(columnOf(["", ""])).toEqual({ longest: 0, most: "short", breaks: false });
  expect(columnOf([])).toEqual({ longest: 0, most: "short", breaks: false });
});

test("only a word longer than a column can be has to break", () => {
  expect(columnOf(["Reconciliations of the year"]).breaks).toBe(false);
  expect(columnOf(["see src/server/limits.ts"]).breaks).toBe(true);
});

test("amounts and dates stay on one line, and words don't have to", () => {
  for (const cell of ["$18,240.00", "−5.2 %", "820 ms", "~$5 a month", "(1,204)", "3 of 12", "12 orders", "2026-12-30", "Dec 30, 2026", "Q1 2026"]) {
    expect([cell, staysWhole(cell)]).toEqual([cell, true]);
  }
  for (const cell of ["", "Waiting", "In review", "Goods in 2026", "$0 (about $3,400 under plan)"]) {
    expect([cell, staysWhole(cell)]).toEqual([cell, false]);
  }
});
