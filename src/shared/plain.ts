import { type Block, type Inline, readMarkdown, wordsOf } from "./markdown";

/** A stretch of words, out of whatever it was in. */
interface Words {
  text: string;
  from: "text" | "table" | "code";
  /** A further line of what came before it. */
  goesOn: boolean;
}

/** `lead` is for what is in a list: the number before its first words, or nothing. */
function* wordsIn(blocks: Block[], lead = ""): Generator<Words> {
  for (const block of blocks) {
    switch (block.kind) {
      case "text":
        for (const [i, line] of linesOf(block.inside).entries()) {
          yield { text: (i === 0 ? lead : "") + wordsOf(line), from: "text", goesOn: i > 0 };
        }
        break;
      case "heading":
        yield { text: lead + wordsOf(block.inside), from: "text", goesOn: false };
        break;
      case "code":
        yield { text: lead + block.text, from: "code", goesOn: false };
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
    lead = "";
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

/** Whether something else can come right after it: it ends a sentence, or leads up to what comes. */
const endsItself = (text: string): boolean => /[.!?:;,…]["'”’»)\]]*$/.test(text);

/** Parts of a message one after the other, as sentences. */
export function inOneLine(parts: Words[]): string {
  let line = "";
  let before = "";
  for (const { text, goesOn } of parts) {
    if (before) line += goesOn || endsItself(before) ? " " : ". ";
    line += text;
    before = text;
  }
  return line;
}

/** One line of plain text for dense rows: the same message without its markup. */
export const plainText = (text: string): string => inOneLine(partsOf(text));

/** The first line of it that says something. */
export const firstLine = (text: string): string => partsOf(text)[0]?.text ?? "";

const TITLE = 80;

/** What fits in a title, cut between two words. */
export function firstWords(text: string): string {
  if (text.length <= TITLE) return text;
  const cut = text.slice(0, TITLE);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), TITLE / 2)).replace(/[\s,;:.–—-]+$/, "")}…`;
}
