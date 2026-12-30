/**
 * The part of Markdown that agents write, read into plain data. Whatever shows it makes its own elements
 * from that, so what somebody wrote can never become HTML. Anything it isn't sure of stays as it was written.
 */

export type Inline =
  | string
  | { kind: "break" }
  | { kind: "code"; text: string }
  | { kind: "strong" | "em" | "del"; inside: Inline[] }
  /** `bare` when the address was written out, so there is no name for it. */
  | { kind: "link"; href: string; inside: Inline[]; bare: boolean };

export type Align = "left" | "center" | "right" | null;

export interface ListItem {
  /** Its number, as it was written. */
  number: number | null;
  /** Whether its box is ticked, when it has one. */
  checked: boolean | null;
  /** After an empty line. */
  gap: boolean;
  blocks: Block[];
}

export type Block = {
  /** After an empty line. */
  gap: boolean;
} & (
  | { kind: "text"; inside: Inline[] }
  | { kind: "heading"; level: number; inside: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "list"; ordered: boolean; items: ListItem[] }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { kind: "rule" }
);

/** Lists and quotes in each other, before what is further in is only text. */
const MOST_NESTED = 6;
/** Bold in italics in bold. */
const MOST_SPANS = 6;
/** With more columns than this it is something else. */
const MOST_COLUMNS = 24;

interface Reading {
  /** Leaves out the `**` of something bold whose end was cut off. */
  tidy?: boolean;
}

export function readMarkdown(text: string, how: Reading = {}): Block[] {
  return readBlocks(text.replace(/\r\n?/g, "\n").split("\n"), 0, how);
}

// ---------------------------------------------------------------- lines

/** How far in a line starts, with a tab as far as the next fourth column. */
function indentOf(line: string): number {
  let at = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") at++;
    else if (line[i] === "\t") at += 4 - (at % 4);
    else break;
  }
  return at;
}

/** The line without the first `columns` of the room before it. */
function outdent(line: string, columns: number): string {
  let i = 0;
  for (let at = 0; at < columns && i < line.length; i++) {
    if (line[i] === " ") at++;
    else if (line[i] === "\t") at += 4 - (at % 4);
    else break;
  }
  return line.slice(i);
}

interface Fence {
  mark: string;
  indent: number;
}

function fenceAt(line: string): Fence | null {
  const m = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
  // With more of them on the same line it is code within the text
  return m && !(m[1]![0] === "`" && m[2]!.includes("`")) ? { mark: m[1]!, indent: indentOf(line) } : null;
}

function closes(line: string, { mark }: Fence): boolean {
  const text = line.trim();
  return text.length >= mark.length && text === mark[0]!.repeat(text.length);
}

function headingAt(line: string): { level: number; text: string } | null {
  const m = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/.exec(line);
  if (!m) return null;
  // Some close it with as many again
  const text = m[2]!.trimEnd();
  let end = text.length;
  while (text[end - 1] === "#") end--;
  const closed = end < text.length && (end === 0 || /\s/.test(text[end - 1]!));
  return { level: m[1]!.length, text: closed ? text.slice(0, end).trimEnd() : text };
}

function isRule(line: string): boolean {
  if (!/^ {0,3}[-*_]/.test(line)) return false;
  const marks = line.replace(/\s+/g, "");
  return marks.length >= 3 && marks === marks[0]!.repeat(marks.length);
}

interface ItemLine {
  indent: number;
  /** Where its text starts. */
  offset: number;
  mark: string;
  number: number | null;
  text: string;
}

function itemAt(line: string): ItemLine | null {
  const m = /^([ \t]*)([-*•]|(\d{1,9})[.)])([ \t]+)(\S.*)$/.exec(line);
  if (!m || isRule(line)) return null;
  const indent = indentOf(m[1]!);
  const room = m[4]!.length > 4 ? 1 : m[4]!.length;
  return { indent, offset: indent + m[2]!.length + room, mark: m[2]!, number: m[3] ? Number(m[3]) : null, text: m[5]! };
}

/** Not for `>90%` or `>=5`, which say "more than". */
const isQuote = (line: string): boolean => /^[ \t]*>(?:[\s>]|$|\p{L})/u.test(line);

// ---------------------------------------------------------------- tables

/** The cells of a line, on every `|` that has no backslash before it. */
function cellsOf(line: string, codeToo = true): string[] {
  const row = line.trim();
  const cells: string[] = [];
  let cell = "";
  for (let i = row[0] === "|" ? 1 : 0; i < row.length; i++) {
    const c = row[i]!;
    if (c === "\\" && row[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (c === "|") {
      cells.push(cell.trim());
      cell = "";
    } else if (c === "`" && !codeToo) {
      const end = row.indexOf("`", i + 1);
      const code = end < 0 ? c : row.slice(i, end + 1);
      cell += code;
      i += code.length - 1;
    } else cell += c;
  }
  if (cell.trim() || cells.length === 0) cells.push(cell.trim());
  return cells;
}

/** As many cells as there are columns. What is left over stays in the last one, so nothing goes missing. */
function rowOf(line: string, columns: number): string[] {
  let cells = cellsOf(line);
  // A `|` in code was most likely meant as part of it
  if (cells.length > columns && line.includes("`")) cells = cellsOf(line, false);
  return cells.length > columns ? [...cells.slice(0, columns - 1), cells.slice(columns - 1).join(" | ")] : cells;
}

function tableAt(lines: string[], i: number, how: Reading): { table: Block; next: number } | null {
  const top = lines[i]!;
  const under = lines[i + 1];
  if (under === undefined || !top.includes("|") || !under.includes("|") || !/^[\s|:-]+$/.test(under)) return null;
  const marks = cellsOf(under);
  if (marks.length > MOST_COLUMNS || !marks.every((m) => /^:?-+:?$/.test(m))) return null;
  const barred = (line: string) => line.trimStart().startsWith("|");
  const framed = barred(top);
  const count = cellsOf(top).length;
  if (count !== marks.length && !(framed && barred(under) && count <= MOST_COLUMNS)) return null;
  const columns = Math.max(count, marks.length);

  const read = (cells: string[]) => cells.map((c) => readInline(c, how));
  const rows: Inline[][][] = [];
  let next = i + 2;
  for (; next < lines.length; next++) {
    const line = lines[next]!;
    if (framed ? !barred(line) : !line.includes("|") || itemAt(line) || headingAt(line) || isQuote(line)) break;
    rows.push(read(rowOf(line, columns)));
  }
  const align = Array.from({ length: columns }, (_, c): Align => {
    const mark = marks[c] ?? "";
    if (!mark.endsWith(":")) return mark.startsWith(":") ? "left" : null;
    return mark.startsWith(":") ? "center" : "right";
  });
  return { table: { kind: "table", gap: false, align, head: read(rowOf(top, columns)), rows }, next };
}

// ---------------------------------------------------------------- blocks

function readBlocks(lines: string[], depth: number, how: Reading): Block[] {
  const out: Block[] = [];
  const nests = depth < MOST_NESTED;
  let gap = false;
  let text: string[] = [];
  let textGap = false;

  const endText = () => {
    if (text.length > 0) out.push({ kind: "text", gap: textGap, inside: readInline(text.join("\n"), how) });
    text = [];
  };
  const addText = (line: string) => {
    if (text.length === 0) textGap = gap;
    gap = false;
    text.push(line.trim());
  };
  const add = (block: Block) => {
    endText();
    out.push({ ...block, gap });
    gap = false;
  };

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    if (!line.trim()) {
      endText();
      gap = out.length > 0;
      i++;
      continue;
    }

    const fence = fenceAt(line);
    if (fence) {
      const code: string[] = [];
      for (i++; i < lines.length && !closes(lines[i]!, fence); i++) code.push(outdent(lines[i]!, fence.indent));
      i++;
      if (code.some((l) => l.trim())) add({ kind: "code", gap, text: code.join("\n") });
      continue;
    }

    const heading = headingAt(line);
    if (heading) {
      add({ kind: "heading", gap, level: heading.level, inside: readInline(heading.text, how) });
      i++;
      continue;
    }

    if (isRule(line)) {
      endText();
      // Between two things, or it divides nothing
      if (out.length > 0 && out.at(-1)!.kind !== "rule") add({ kind: "rule", gap });
      i++;
      continue;
    }

    const found = tableAt(lines, i, how);
    if (found) {
      add(found.table);
      i = found.next;
      continue;
    }

    if (isQuote(line)) {
      const quoted: string[] = [];
      for (; i < lines.length && isQuote(lines[i]!); i++) quoted.push(lines[i]!.replace(nests ? /^[ \t]*> ?/ : /^[\s>]+/, ""));
      if (nests) add({ kind: "quote", gap, blocks: readBlocks(quoted, depth + 1, how) });
      else quoted.filter(Boolean).forEach(addText);
      continue;
    }

    const item = nests ? itemAt(line) : null;
    if (item) {
      const { list, next } = listAt(lines, i, item, depth, how);
      if (list) add(list);
      else addText(line);
      i = next;
      continue;
    }

    addText(line);
    i++;
  }
  endText();
  while (out.at(-1)?.kind === "rule") out.pop();
  return out;
}

/** "- 5%" on its own is less, not a list. */
const isMinus = ({ mark, text }: ItemLine): boolean => mark === "-" && /^(?:[$€£]\s?\d|\d[\d.,]*\s?%)/.test(text);

/** The list that starts here, however far in its parts are: agents don't count spaces. */
function listAt(lines: string[], start: number, first: ItemLine, depth: number, how: Reading): { list: Block | null; next: number } {
  const ordered = first.number !== null;
  const items: ListItem[] = [];
  let i = start;
  let gap = false;
  for (let item: ItemLine | null = first; item; ) {
    const { indent, offset } = item;
    const checkbox = /^\[([ xX])\][ \t]+(?=\S)/.exec(item.text);
    const inside = [checkbox ? item.text.slice(checkbox[0].length) : item.text];
    let fence = fenceAt(inside[0]!);
    // Where what belongs to it starts
    let margin = offset;
    let empty = 0;
    for (i++; i < lines.length; i++) {
      const line = lines[i]!;
      if (!fence && !line.trim()) {
        empty++;
        continue;
      }
      const at = indentOf(line);
      if (!fence && at < indent + (empty > 0 || itemAt(line) ? 2 : 1)) break;
      if (inside.length === 1 && line.trim()) margin = Math.min(margin, at);
      for (; empty > 0; empty--) inside.push("");
      inside.push(outdent(line, margin));
      if (fence) fence = closes(line, fence) ? null : fence;
      else fence = fenceAt(line);
    }
    items.push({
      number: item.number,
      checked: checkbox ? checkbox[1] !== " " : null,
      gap,
      blocks: readBlocks(inside, depth + 1, how),
    });
    const next = i < lines.length ? itemAt(lines[i]!) : null;
    if (items.length === 1 && inside.length === 1 && isMinus(first) && !(next && next.mark === first.mark)) return { list: null, next: i - empty };
    gap = empty > 0;
    item = next && (next.number !== null) === ordered && next.indent >= first.indent ? next : null;
    // An empty line after the list is for what follows
    if (!item) i -= empty;
  }
  // Some number every item 1 and leave the counting to whoever shows it
  if (ordered && items.length > 1 && items.every((it) => it.number === first.number)) {
    items.forEach((it, n) => (it.number = first.number! + n));
  }
  return { list: { kind: "list", gap: false, ordered, items }, next: i };
}

// ---------------------------------------------------------------- within a line

/** Something that may turn out to begin a part of the text. */
interface Opener {
  mark: "*" | "_" | "~" | "[";
  /** How many of them. */
  count: number;
  /** Where it is in what has been read. */
  at: number;
  /** Where it is in the text. */
  from: number;
  line: number;
  /** The most parts in each other after it. */
  nested: number;
}

const SPECIAL = /[`*_~\]\\<\n]|!?\[|https?:\/\//g;
const ANGLED_LINK = /<(https?:\/\/[^\s<>]+)>/y;
const LINE_BREAK = /<br\s*\/?>/iy;

const isSpace = (c: string | undefined): boolean => c === undefined || /\s/.test(c);
const isWord = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}_]/u.test(c);
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";
/** What a lone `*` or `_` can stand before: the start of words, not of a file's ending or a path. */
const startsWords = (c: string | undefined): boolean => isWord(c) || (c !== undefined && /["'“‘(`[$#@+&*~…¿¡]|[^\x00-\x7f]/.test(c) && !isSpace(c));

export function readInline(text: string, { tidy = false }: Reading = {}): Inline[] {
  const out: Inline[] = [];
  const open: Opener[] = [];
  /** How many of each are open, so nothing looks for one that isn't there. */
  const waiting: Record<string, number> = {};
  let line = 0;
  let lastSpace = -1;
  /** A link can't be in another one: the brackets around it are only brackets. */
  let deaf = 0;
  let ticks: Map<number, { at: number[]; next: number }> | null = null;
  /** No link's address ends before this. */
  let noAddress = 0;

  const count = (o: Opener, by: number) => (waiting[o.mark + o.count] = (waiting[o.mark + o.count] ?? 0) + by);
  const isOpen = (...marks: string[]) => marks.some((m) => (waiting[m] ?? 0) > 0);
  const within = (nested: number) => {
    const around = open.at(-1);
    if (around) around.nested = Math.max(around.nested, nested);
  };
  const begin = (o: Omit<Opener, "at" | "nested">, written: string) => {
    deaf = Math.min(deaf, open.length);
    const opener = { ...o, at: out.length, nested: 0 };
    open.push(opener);
    count(opener, 1);
    out.push(written);
  };
  /** Takes the last one off. When nothing came of it, it stays what was written. */
  const drop = (unused = true): Opener => {
    const o = open.pop()!;
    count(o, -1);
    within(o.nested);
    if (unused && tidy && o.mark === "*" && o.count === 2) out[o.at] = "";
    return o;
  };

  /** Ends what one or more of these marks began. Says how many it had no use for. */
  const end = (mark: "*" | "_" | "~", marks: number, from: number): number => {
    let left = marks;
    while (left > 0) {
      const fits = left === 3 ? [1, 2, 3] : [left, 3];
      if (!isOpen(...fits.map((n) => mark + n))) return left;
      while (open.at(-1)!.mark !== mark || !fits.includes(open.at(-1)!.count)) drop();
      const o = open.at(-1)!;
      const use = Math.min(o.count, left, 2);
      const refused =
        // One mark is easily just a mark, so what it is around stays on its line
        (use === 1 && o.line !== line) ||
        o.from + o.count === from ||
        // Names in code look like __this__
        (mark === "_" && use === 2 && lastSpace < o.from);
      const nested = o.nested + 1;
      if (refused || nested > MOST_SPANS) {
        drop();
        return left;
      }
      const inside = joined(out.splice(o.at + 1));
      drop(false);
      out.pop();
      left -= use;
      if (o.count > use) begin({ mark, count: o.count - use, from: o.from, line: o.line }, mark.repeat(o.count - use));
      within(nested);
      out.push({ kind: mark === "~" ? "del" : use === 2 ? "strong" : "em", inside });
    }
    return 0;
  };

  for (let i = 0; i < text.length; ) {
    SPECIAL.lastIndex = i;
    const m = SPECIAL.exec(text);
    const to = m?.index ?? text.length;
    if (to > i) {
      const plain = text.slice(i, to);
      const space = plain.lastIndexOf(" ");
      if (space >= 0) lastSpace = i + space;
      out.push(plain);
    }
    if (!m) break;
    i = to;
    const c = m[0];

    if (c === "\n") {
      out.push({ kind: "break" });
      line++;
      lastSpace = i++;
    } else if (c === "\\") {
      const escapes = isEscape(text, i);
      const twice = text[i + 1] === c;
      out.push(escapes ? text[i + 1]! : twice ? c + c : c);
      i += escapes || twice ? 2 : 1;
    } else if (c === "`") {
      let n = 1;
      while (text[i + n] === "`") n++;
      ticks ??= ticksIn(text);
      const same = ticks.get(n)!;
      while (same.at[same.next]! <= i) same.next++;
      const close = same.at[same.next];
      const code = close === undefined ? "" : text.slice(i + n, close);
      if (close === undefined || code.includes("\n")) {
        out.push("`".repeat(n));
        i += n;
      } else {
        // `` `a` `` has spaces only to keep them apart
        out.push({ kind: "code", text: /^ .*[^ ].* $/.test(code) && code.includes("`") ? code.slice(1, -1) : code });
        i = close + n;
      }
    } else if (c === "*" || c === "_" || c === "~") {
      let n = 1;
      while (text[i + n] === c) n++;
      const before = text[i - 1];
      const after = text[i + n];
      const { opens, ends } = roleOf(c, n, before, after, text[i + n + 1]);
      let left = n;
      if (ends) left = end(c, n, i);
      if (left > 0 && opens) begin({ mark: c, count: left, from: i, line }, c.repeat(left));
      else if (left > 0) out.push(c.repeat(left));
      i += n;
    } else if (c === "[" || c === "![") {
      begin({ mark: "[", count: 1, from: i, line }, c);
      i += c.length;
    } else if (c === "]") {
      i++;
      if (!isOpen("[1")) {
        out.push(c);
        continue;
      }
      while (open.at(-1)!.mark !== "[") drop();
      const live = open.length > deaf;
      const o = open.at(-1)!;
      const address = live && text[i] === "(" && i >= noAddress ? addressAt(text, i + 1) : null;
      if (typeof address === "number") noAddress = address;
      drop();
      if (address === null || typeof address === "number" || (o.at === out.length - 1 && out[o.at] === "[")) {
        out.push(c);
        continue;
      }
      // Not a picture either: that would be fetched from wherever somebody says
      const inside = joined(withoutLinks(out.splice(o.at + 1)));
      out.pop();
      if (inside.length === 0) inside.push(shortAddress(address.href));
      out.push(address.opens ? { kind: "link", href: address.href, inside, bare: false } : { kind: "code", text: wordsOf(inside) });
      deaf = open.length;
      i = address.end;
    } else if (c === "<") {
      ANGLED_LINK.lastIndex = LINE_BREAK.lastIndex = i;
      const link = ANGLED_LINK.exec(text);
      const br = link ? null : LINE_BREAK.exec(text);
      if (link) out.push(bareLink(link[1]!));
      else out.push(br ? { kind: "break" } : c);
      i += (link ?? br)?.[0].length ?? 1;
    } else {
      const url = urlAt(text, i, isOpen("[1"), `.,;:!?*${isOpen("_1", "_2") ? "_" : ""}${isOpen("~2") ? "~" : ""}`);
      if (url.length > c.length) out.push(bareLink(url));
      else out.push(url);
      i += url.length;
    }
  }
  while (open.length > 0) drop();
  return joined(out);
}

/**
 * Whether a backslash is there to keep the next sign from meaning something. Elsewhere it is part of what
 * somebody wrote: a path, a pattern, or a key to press.
 */
function isEscape(text: string, i: number): boolean {
  const next = text[i + 1];
  if (next === undefined) return false;
  if ("*_~`[]|<".includes(next)) return true;
  const before = text[i - 1];
  if (before === undefined || before === "\n") return "#>+-".includes(next);
  return next === "." && isDigit(before) && isSpace(text[i + 2]);
}

/** Whether marks can begin something here, and end it. */
function roleOf(c: "*" | "_" | "~", n: number, before?: string, after?: string, second?: string): { opens: boolean; ends: boolean } {
  const opens = !isSpace(after);
  const ends = !isSpace(before);
  if (n > 3 || (c === "~" && n !== 2) || (c === "_" && n > 2)) return { opens: false, ends: false };
  if (c === "~") return { opens, ends };
  if (c === "_") {
    // Not in a path, nor in names like _this_.ts
    const goesOn = isWord(after) || (after !== undefined && /[/=(\\-]/.test(after)) || (after === "." && isWord(second));
    return { opens: opens && startsWords(after) && !isWord(before) && !/[/.\\=@$-]/.test(before ?? " "), ends: ends && before !== "/" && !goesOn };
  }
  if (n === 1) return { opens: opens && startsWords(after) && !isWord(before) && before !== "/", ends: ends && before !== "/" && !isWord(after) };
  // 2**3 is a sum, and a/**/b or **/*.ts a path
  const isPath = after === "/" && (isWord(before) || before === "/" || second === "*");
  return { opens: opens && !isPath && !(isDigit(before) && isDigit(after)), ends: ends && !(before === "/" && after === "/") };
}

/** Where backticks are, by how many there are together. */
function ticksIn(text: string): Map<number, { at: number[]; next: number }> {
  const all = new Map<number, { at: number[]; next: number }>();
  for (const { 0: run, index } of text.matchAll(/`+/g)) {
    const same = all.get(run.length);
    if (same) same.at.push(index);
    else all.set(run.length, { at: [index], next: 0 });
  }
  return all;
}

const OPENS = /^(?:https?|t3-thread|t3code):\/\/./;
/** Files on the computer an agent runs on, which nothing here can open. */
const FILE = /^(?:file:\/\/\/|\/)./;

/** The address in `[name](address)`, or up to where there is no end to one. */
function addressAt(text: string, start: number): { href: string; opens: boolean; end: number } | number | null {
  const opens = OPENS.test(text.slice(start, start + 16));
  if (!opens && !FILE.test(text.slice(start, start + 16))) return null;
  let depth = 0;
  let first = -1;
  let i = start;
  for (; i < text.length && !isSpace(text[i]); i++) {
    if (text[i] === "(") depth++;
    if (text[i] !== ")") continue;
    if (first < 0) first = i;
    if (depth-- === 0) return { href: text.slice(start, i), opens, end: i + 1 };
  }
  if (first >= 0) return { href: text.slice(start, first), opens, end: first + 1 };
  // [name](address "what a mouse would show")
  const title = /^[ \t]+(?:"[^"\n]*"|'[^'\n]*')[ \t]*\)/.exec(text.slice(i, i + 300));
  return title ? { href: text.slice(start, i), opens, end: i + title[0].length } : i;
}

/** The address that starts here. What is in `noEnd` belongs to the sentence, and so does a bracket without its other half. */
function urlAt(text: string, start: number, inBrackets: boolean, noEnd: string): string {
  let round = 0;
  let square = 0;
  let to = start;
  for (; to < text.length && !/[\s<>"'`]/.test(text[to]!); to++) {
    const c = text[to]!;
    if (c === "]" && square === 0 && inBrackets) break;
    round += c === "(" ? 1 : c === ")" ? -1 : 0;
    square += c === "[" ? 1 : c === "]" ? -1 : 0;
  }
  for (; to > start; to--) {
    const c = text[to - 1]!;
    if (c === ")" && round < 0) round++;
    else if (c === "]" && square < 0) square++;
    else if (!noEnd.includes(c)) break;
  }
  return text.slice(start, to);
}

const shortAddress = (url: string): string => url.replace(/^https?:\/\/(www\.)?/, "");
const bareLink = (href: string): Inline => ({ kind: "link", href, inside: [shortAddress(href)], bare: true });

/** Text that came in pieces, in one. */
function joined(parts: Inline[]): Inline[] {
  const out: Inline[] = [];
  let text: string[] = [];
  const flush = () => {
    const whole = text.join("");
    if (whole) out.push(whole);
    text = [];
  };
  for (const part of parts) {
    if (typeof part === "string") {
      text.push(part);
      continue;
    }
    flush();
    out.push(part);
  }
  flush();
  return out;
}

const withoutLinks = (parts: Inline[]): Inline[] =>
  parts.flatMap((p): Inline[] => {
    if (typeof p === "string" || !("inside" in p)) return [p];
    const inside = withoutLinks(p.inside);
    return p.kind === "link" ? inside : [{ ...p, inside }];
  });

/** Only the words, on one line. An address nobody named is all there is to say about a link. */
export const wordsOf = (parts: Inline[]): string =>
  parts
    .map((p) => {
      if (typeof p === "string") return p;
      if (p.kind === "break") return " ";
      if (p.kind === "code") return p.text;
      return p.kind === "link" && p.bare ? p.href : wordsOf(p.inside);
    })
    .join("");
