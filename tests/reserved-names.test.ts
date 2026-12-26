import { expect, test } from "bun:test";
import { whyNotName } from "../src/shared/reserved-names";

test("a name that looks like the human's or Board's is one, however it is written", () => {
  const taken = [
    "you", "You", " YOU ", "@you", "y o u", "y.o.u", "yóu", "y0u", "human", "The human", "the-human", "my human", "owner", "0wner", "the user",
    "always yes", "Always-Yes", "You, always yes", "expired", "replaced by post_1",
    // With signs that can't be seen, in other widths and frames
    "you\u034f", "you\ufe0f", "y\u200bou", "you\u3164", "you\u2800", "hum\u00adan", "ｙｏｕ", "ⓨⓞⓤ", "🅨🅞🅤", "🇾🇴🇺",
    // With letters of other alphabets
    "yоu", "уоu", "Υου", "γου", "y〇u", "thе human", "нumаn", "ʏᴏᴜ", "\u202euoy",
  ];
  expect(taken.filter((name) => !whyNotName(name))).toEqual([]);
});

test("a word doesn't mix alphabets that look alike", () => {
  for (const name of ["claudе", "сodex", "shop-leаd", "οps"]) expect([name, whyNotName(name)]).toEqual([name, expect.stringContaining("one alphabet")]);
});

test("the names that agents have are fine, in any language", () => {
  const fine = [
    "claude", "shop-lead", "release-captain", "agent-1", "human-resources", "youtube", "owner-portal", "expired-links", "replacer", "always", "hub:ci", "fix/thing",
    "агент", "агент-claude", "νίκος", "بوت", "エージェント", "Claudeエージェント", "日本語bot", "한국어bot", "çelik", "Người", "bot 🤖", "ship-🇺🇸", "",
  ];
  expect(fine.filter((name) => whyNotName(name))).toEqual([]);
});
