import { type Block, type Inline, readMarkdown, wordsOf } from "./markdown";

/** A stretch of words, out of whatever it was in. */
interface Words {
  text: string;
  from: "text" | "heading" | "item" | "table" | "code";
  /** A further line of what came before it. */
  goesOn: boolean;
}

/** `lead` is for what is in a list: the number before its first words, or nothing. */
function* wordsIn(blocks: Block[], lead?: string): Generator<Words> {
  for (const block of blocks) {
    const from = lead === undefined ? "text" : "item";
    const before = lead ?? "";
    switch (block.kind) {
      case "text":
        for (const [i, line] of linesOf(block.inside).entries()) {
          yield { text: (i === 0 ? before : "") + wordsOf(line), from, goesOn: i > 0 };
        }
        break;
      case "heading":
        yield { text: before + wordsOf(block.inside), from: "heading", goesOn: false };
        break;
      case "code":
        yield { text: before + block.text, from: "code", goesOn: false };
        break;
      case "quote":
        yield* wordsIn(block.blocks, lead);
        break;
      case "list":
        for (const { number, blocks } of block.items) yield* wordsIn(blocks, number === null ? "" : `${number}. `);
        break;
      case "table":
        for (const row of [block.head, ...block.rows]) {
          yield { text: row.map(wordsOf).filter((w) => w.trim()).join(", "), from: "table", goesOn: false };
        }
    }
    lead = undefined;
  }
}

function linesOf(parts: Inline[]): Inline[][] {
  const lines: Inline[][] = [[]];
  for (const part of parts) {
    if (typeof part !== "string" && part.kind === "break") lines.push([]);
    else lines.at(-1)!.push(part);
  }
  return lines;
}

const PICTURES = /!\[[^\]\n]{0,500}\](?:\([^\s)]{0,2000}\))?|!\[[^\]\n]{0,500}$|\[Attached image[^\]]{0,500}\]/gi;

/** What a message says, without its markup and pictures, in the parts it has. */
export function partsOf(text: string): Words[] {
  const parts: Words[] = [];
  for (const part of wordsIn(readMarkdown(text.replace(PICTURES, ""), { tidy: true }))) {
    const words = part.text.replace(/\s+/g, " ").trim();
    if (words) parts.push({ ...part, text: words });
  }
  return parts;
}

/** Whether a sentence or a list can go on after it without anything in between. */
export const endsItself = (text: string): boolean => /[.!?:;,…]$/.test(text);

/** One line of plain text for dense rows: the same message without its markup. */
export function plainText(text: string): string {
  let line = "";
  let last: Words["from"] | null = null;
  for (const { text: words, from, goesOn } of partsOf(text)) {
    const apart = last && !goesOn && !(isProse(last) && isProse(from)) && !endsItself(line);
    // The dot stays with what is before it, so that no line starts with one
    line += `${last ? (apart ? "\u00a0· " : " ") : ""}${words}`;
    last = from;
  }
  return line;
}

const isProse = (from: Words["from"]): boolean => from === "text" || from === "code";

/** The first line of it that says something. */
export const firstLine = (text: string): string => partsOf(text)[0]?.text ?? "";

const TITLE = 80;

/** What fits in a title, cut between two words. */
export function firstWords(text: string): string {
  if (text.length <= TITLE) return text;
  const cut = text.slice(0, TITLE);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), TITLE / 2)).replace(/[\s,;:.·–—-]+$/, "")}…`;
}
