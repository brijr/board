/** Take up room and show nothing. */
const BLANK = /[\s\p{Cc}\u115f\u1160\u2800\u3164\uffa0\u{1d159}]+/gu;
/** Show nothing at all, turn the direction of a line around, or mean something only in one font. */
const UNSEEN = /[\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu;

/** One line of what somebody else wrote, with nothing in it that can't be seen. */
export const visible = (text: string): string =>
  text
    .replace(BLANK, " ")
    .replace(UNSEEN, "")
    // Marks piled on one letter reach into the lines around it
    .replace(/(\p{M}{2})\p{M}+/gu, "$1")
    .replace(/ {2,}/g, " ")
    .trim();
