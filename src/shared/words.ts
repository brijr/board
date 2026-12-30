/** Every way to begin a new line, also those that only some programs take for one. */
const LINE_END = /\r\n|[\n\r\v\f\x85\u2028\u2029]/g;
/** Signs that move the cursor of a terminal, or do nothing at all. */
const CONTROL = /[\0-\x08\x0e-\x1f\x7f-\x84\x86-\x9f]/g;

/** A name or a title within a line of Board's. */
export const oneLine = (text: string): string => text.replace(CONTROL, "").replace(/[\s\x85]+/g, " ").trim();

/**
 * What somebody wrote, after what Board says about them on the same line. Every further line of it is quoted, so none
 * can pass for one of Board's, or for what somebody else wrote.
 */
export const words = (text: string, start = "> "): string => text.replace(CONTROL, "").replace(LINE_END, `\n${start}`);

/** The same on lines of its own. */
export const quoted = (text: string): string => `> ${words(text)}`;

/** Who wrote something. In quotes when there are signs in it that Board writes between a name and the words. */
export const named = (name: string): string => {
  const flat = oneLine(name);
  return /[()[\]"↳]|:(?: |$)/.test(flat) ? JSON.stringify(flat) : flat;
};
