/** One line of plain text for dense rows: the same message without its markup. */
export function plainText(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/!\[[^\]\n]*\](?:\([^\s)]*\))?/g, "")
    .replace(/!\[[^\]\n]*$/g, "")
    .replace(/\[Attached image[^\]]*\]/gi, "")
    .replace(/\[([^\]\n]+)\]\((?:https?|t3-thread|t3code):\/\/[^\s)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const TITLE = 80;

/** What fits in a title, cut between two words. */
export function firstWords(text: string): string {
  if (text.length <= TITLE) return text;
  const cut = text.slice(0, TITLE);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), TITLE / 2)).replace(/[\s,;:.–—-]+$/, "")}…`;
}
