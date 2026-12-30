/** Up to this many letters, a cell or a word stays on one line as long as it can. */
const SHORT = 16;

export interface Column {
  /** Of its longest cell. */
  longest: number;
  /** What most of its cells are: a few words or a number, some text, or a lot of it. */
  most: "short" | "text" | "long";
  /** Whether a word in it is so long, like an address, that it has to break. */
  breaks: boolean;
}

/** What a column of a table is made of. One cell in four can be longer than the rest: that one wraps, and the others don't make room for it. */
export function columnOf(cells: string[]): Column {
  const lengths = cells.map((c) => c.length).filter(Boolean).sort((a, b) => a - b);
  const longest = lengths.at(-1) ?? 0;
  const apart = lengths.length > 2 ? Math.max(1, Math.floor(lengths.length / 4)) : 0;
  // Unless it would be ever so many lines
  const usual = Math.max(lengths.at(-1 - apart) ?? 0, longest / 3);
  return {
    longest,
    most: usual <= SHORT ? "short" : usual <= 72 ? "text" : "long",
    breaks: cells.some((c) => c.split(/\s+/).some((word) => word.length > SHORT)),
  };
}

/** Whether a cell is an amount, a date or something like it, which never goes over two lines. */
export const staysWhole = (cell: string): boolean => isShort(cell) && (/^[^\p{L}\d]*\d/u.test(cell) || (/\d/.test(cell) && !/\p{L}{5}/u.test(cell)));

export const isShort = (cell: string): boolean => cell.length <= SHORT;
