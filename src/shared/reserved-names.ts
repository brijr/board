/**
 * Names that say it is the human, or Board itself. Agents write under any name they like, and what is
 * answered in these is taken for the human's word.
 */
const RESERVED = ["you", "your human", "my human", "human", "the human", "user", "the user", "owner", "the owner", "always yes", "you always yes", "expired", "board", "bodo"];
/** What a question is closed by when the same agent asks a new one. */
const REPLACED = "replaced by";

/** Letters and signs of other alphabets, by the one of ours they look like. */
const LOOKS_LIKE: Record<string, string> = {
  a: "аαɑ", b: "вβ", c: "сϲ", d: "ԁ", e: "еєε", h: "нһհΗ", i: "іιıї", l: "ӏ1|ǀ", m: "мΜ", n: "пոηνΝ",
  o: "оοօσ0〇ㅇ○◯⭕", p: "рρ", r: "гᴦ", s: "ѕ", t: "тτ", u: "υսцμ", v: "ѵ", w: "ԝωш", x: "хχ", y: "уүγΥҮ",
};
const ours = new Map(Object.entries(LOOKS_LIKE).flatMap(([letter, others]) => [...others].map((other) => [other, letter])));

/** Letters in a circle or a square, some of which are only signs to Unicode. */
const FRAMED = [0x1f130, 0x1f150, 0x1f170, 0x1f1e6];
function unframed(sign: string): string {
  const start = FRAMED.find((first) => sign.codePointAt(0)! >= first && sign.codePointAt(0)! < first + 26);
  return start === undefined ? sign : String.fromCharCode(97 + sign.codePointAt(0)! - start);
}

/** What a name looks like at a glance: no accents, spaces, or signs that can't be seen. */
const atAGlance = (name: string): string =>
  [...name.normalize("NFKC")]
    // The capital can look like another letter than the small one
    .map((sign) => ours.get(sign) ?? unframed(sign).toLowerCase())
    .map((sign) => ours.get(sign) ?? sign)
    .join("")
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]|\p{Default_Ignorable_Code_Point}/gu, "");

const taken = new Set(RESERVED.map(atAGlance));

/** Alphabets that people do write in one word with ours. */
const ALONGSIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Common}\p{Script=Inherited}]/u;
/** Small capitals and other letters for writing down sounds, and signs that turn a text around. No name needs them. */
const ODD = /[\u0250-\u02af\u1d00-\u1dbf\ua730\ua731\ua7ae\ua7af\u2c60-\u2c7f\u202a-\u202e\u2066-\u2069]/u;

/** Whether a name says that it is the human or Board itself. */
export const isHumansName = (name: string): boolean => {
  const plain = atAGlance(name);
  return taken.has(plain) || plain.startsWith(atAGlance(REPLACED));
};

const BOARDS_OWN = atAGlance("Board");

/** Why nobody but Board itself can go by a name, wherever they are, or null. Its cards ask for more than an answer. */
export const whyNotBoards = (name: string): string | null =>
  atAGlance(name) === BOARDS_OWN ? `"${keptName(name)}" is what Board itself goes by. Use your own name, like board-agent.` : null;

/** How the board keeps a name. */
export const keptName = (name: string): string => name.trim().slice(0, 80);

/** Why an agent can't go by a name, or null when it can. What counts is what is left of it on the board. */
export const whyNotName = (name: string): string | null =>
  whyNot(keptName(name)) ?? whyNot(keptName(name.replace(/\s+/g, " ")));

function whyNot(name: string): string | null {
  if (isHumansName(name)) {
    return `"${name}" says that it is the human or Board itself, and this is an agent's key. Use your own name.`;
  }
  const mixed = name.normalize("NFKC").split(/[^\p{L}\p{M}\p{N}]+/u).some((word) => {
    const letters = [...word].filter((sign) => /[\p{L}\p{Nd}]/u.test(sign) && !/\d/.test(sign) && !ALONGSIDE.test(sign));
    return letters.some((l) => /\p{Script=Latin}/u.test(l)) && letters.some((l) => !/\p{Script=Latin}/u.test(l));
  });
  return mixed || ODD.test(name) ? `"${name}" has letters that can be taken for others. Use the ones of one alphabet.` : null;
}
