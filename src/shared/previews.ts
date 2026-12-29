import { isPublicHost } from "./addresses";
import type { Post, PostImage } from "./types";

/** What was found out about a link in an update. */
export interface LinkPreview {
  /** The update it was looked up for, the only one that shows the picture. */
  postId: string;
  title: string | null;
  /** Of a pull request or an issue. */
  state: LinkState | null;
  /** Whether it is in a repo the human can write to. Not when that isn't known. */
  own?: boolean;
  image: PostImage | null;
}

export type LinkState = "open" | "draft" | "merged" | "closed";

/** Only what is finished or good to know. The link of a question can be one that works once. */
export const hasPreview = (p: Pick<Post, "state" | "actionUrl">): boolean => Boolean(p.actionUrl) && (p.state === "done" || p.state === "note");

const words = (text: string) => new Set(text.split(" "));

/** Where a site keeps what everybody may read. */
const READING = words(
  "about article articles blog blogs changelog changes collections community company compare customers doc docs documentation examples faq faqs feature features " +
    "guide guides handbook help integrations journal kb learn learning legal library manual manuals news newsroom package packages post posts press pricing privacy product products " +
    "reference references release releases research resources security showcase solutions stories support templates terms topics tutorial tutorials updates use-cases whats-new wiki work"
);
/** The same as the start of a site's name: docs.example.com. */
const READING_SITE = words("blog changelog developer developers docs guide guides handbook help learn news support wiki");
/** Starts of a site's name that lead to an app, to somebody's own page or on to somewhere else. */
const NOT_FOR_READING = words("admin api app apps click clicks console dashboard email go hook hooks id link links mail my portal redirect track tracking url");

/**
 * Words for a page that does something, or that is for one person. Opening it can sign somebody in or
 * out, or use it up, so nobody but the human opens it.
 */
const FOR_ONE_PERSON = words(
  "accept account auth basket bill billing cancel cart claim code credential device deny execute forgot hook invoice join key magic me my order otp pair passcode pay payment " +
    "profile receipt remove reset rollback rsvp saml session settings sso totp trigger validate"
);
const FOR_ONE_PERSON_ANYWHERE =
  /activat|apikey|approv|authentic|authori[sz]|callback|checkout|confirm|credential|delet|invit|log(?:in|off|on|out)|magiclink|oauth|onetime|openid|opt(?:in|out)|passw|recover|redeem|revok|secret|setup|sign(?:in|off|on|out|up)|subscri|token|unlock|verif/;
/** Two words that are one of those together: sign-in, opt_out. */
const IN_TWO = /^(?:api key|check out|log (?:in|off|on|out)|magic link|one time|open id|opt (?:in|out)|set up|sign (?:in|off|on|out|up))$/;

function isForOnePerson(parts: string[]): boolean {
  const low = parts.map((p) => p.toLowerCase());
  return low.some((p, i) => FOR_ONE_PERSON.has(p) || FOR_ONE_PERSON.has(p.replace(/(?:s|ed|d|ing)$/, "")) || FOR_ONE_PERSON_ANYWHERE.test(p) || (i > 0 && IN_TWO.test(`${low[i - 1]} ${p}`)));
}

/** Short words, and those that only people who make software can say. */
const KNOWN = words(
  "a ai algorithm an as at be by css de dns do en es fr go gpt html http https i if in io ios is it ja js jsx ko lazy llm md mcp my nl no npm of on or os pdf php pl png pr proxy pt py r s sdk seo sql " +
    "ssh ssr svg t technology tls to ts tsx tv ui up us ux vs we xml zh 2d 3d 4k a11y b2b css3 e2e es6 h264 html5 i18n k8s l10n mp3 mp4 s3 web3"
);
/** The letters that often follow each letter in a word. A made-up code has other pairs in it. */
const FOLLOWS: Record<string, string> = {
  a: "bcdfgiklmnprstuvwy", b: "aeijlorstu", c: "acehiklorstuy", d: "adegilorsuvy", e: "abcdefghijlmnpqrstvwxy", f: "aefilortuy", g: "aeghilmnorsu", h: "aeilortu",
  i: "abcdefgklmnoprstvxz", j: "eou", k: "aeins", l: "adefiklopstuvy", m: "abeimopsu", n: "acdefgijklmnostuvy", o: "abcdfgiklmnoprstuvw", p: "aehiloprstuy", q: "u",
  r: "abcdefgiklmnoprstuvwy", s: "acefhiklmopstuwy", t: "acehilorstuwy", u: "abcdefgilmnoprst", v: "aeio", w: "aehinors", x: "aceipt", y: "eilmnopst", z: "ae",
};

/** Whether it reads like a word, a year, a small number or a version. */
function isWord(part: string): boolean {
  const word = part.toLowerCase();
  if (KNOWN.has(word) || READING.has(word) || /^(?:\d{1,3}|(?:19|20)\d\d|v\d{1,3})$/.test(word)) return true;
  if (!/^[a-z]{3,20}$/.test(word) || !/[aeiouy]/.test(word)) return false;
  if (word.length === 3) return true;
  const odd = [...word.slice(1)].filter((letter, i) => !FOLLOWS[word[i]!]!.includes(letter)).length;
  return odd <= Math.max(1, (word.length - 1) / 5);
}

/** Its words, one for each capital too: resetPassword is two. */
const partsOf = (text: string) => text.replace(/([a-z\d])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$3 $2").split(/[^A-Za-z\d]+/).filter(Boolean);

/** Whether an address is https on the internet, at the usual port, with no name or password in it. */
function isPlain(url: string): URL | null {
  if (!URL.canParse(url)) return null;
  const at = new URL(url);
  return at.protocol === "https:" && !at.port && !at.username && !at.password && isPublicHost(at.hostname) ? at : null;
}

/** Second-level names that belong to everybody: example.co.uk. */
const SHARED = words("ac co com edu gov ne net or org");

/** A site's name in two: what its owner can put before it as they like, and what they had to register. */
export function siteParts(host: string): [before: string[], own: string[]] {
  const names = host.split(".");
  const isShared = (SHARED.has(names.at(-2) ?? "") && names.at(-1)!.length === 2) || host.endsWith(".ts.net");
  const end = names.length > 2 && isShared ? 3 : 2;
  return [names.slice(0, -end), names.slice(-end)];
}

/** A site's name in words. What stands before the name somebody registered could be anything, so it is looked at like a path. */
function isOrdinarySite(host: string): boolean {
  const [before, [own = "", ...end]] = siteParts(host.replace(/^www\./, ""));
  if (before.length > 2 || !/^[a-z]{2,12}$/.test(end.at(-1) ?? "") || host.split(".").some((name) => name.startsWith("xn--"))) return false;
  const parts = before.flatMap(partsOf);
  if (parts.length > 8 || !parts.every(isWord) || before.some((name) => NOT_FOR_READING.has(name))) return false;
  return partsOf(own).every((part) => /^[a-z]{1,30}$/.test(part) || isWord(part)) && !isForOnePerson([...parts, ...partsOf(own)]);
}

/** A folder or a page: words, or a date or a version. Numbers with nothing said about them could be a code. */
const isOrdinaryName = (name: string): boolean => {
  const parts = partsOf(name);
  if (parts.length === 0 || !parts.every(isWord) || parts.filter((p) => p.length === 1 && /[a-z]/i.test(p)).length > 2) return false;
  return parts.some((p) => /[a-z]{2}|v\d/i.test(p)) || /^(?:\d{1,4}|\d{4}-\d\d(?:-\d\d)?|\d{1,3}(?:\.\d{1,3}){1,2})$/.test(name);
};

/** An agent picks the address and its site gets to see it, so there is only so much that can be said in one. */
const MAX_ADDRESS = 90;
const LANGUAGE = /^[a-z]{2}(?:[-_][a-z]{2})?$/i;
const YEAR = /^(?:19|20)\d\d$/;

/**
 * Whether the board itself may open a link that an agent picked. Only what plainly is a page for everybody:
 * the front page of a site, or something in a place for reading, with nothing but a few words in its address.
 * Anything else shows as its address.
 */
export function mayOpen(url: string): boolean {
  const at = isPlain(url);
  if (!at || at.href.length > MAX_ADDRESS || !isOrdinarySite(at.hostname) || /[?#]/.test(url) || !/^[\w./-]+$/.test(at.pathname)) return false;
  const all = at.pathname.split("/").filter(Boolean);
  const names = LANGUAGE.test(all[0] ?? "") ? all.slice(1) : all;
  if (names.length === 0) return true;
  if (names.length > 8 || !names.every(isOrdinaryName) || isForOnePerson(names.flatMap(partsOf))) return false;
  const [first] = at.hostname.split(".");
  return READING_SITE.has(first!) || names.slice(0, 2).some((name) => READING.has(name.toLowerCase()) || YEAR.test(name));
}

/** Whether it may get the picture a page names. Those often have a made-up name, and options after it on the page's own site. */
export function mayOpenPicture(url: string, page: string): boolean {
  const at = isPlain(url);
  if (!at || at.href.length > 1000) return false;
  return !isForOnePerson(partsOf(`${at.hostname} ${at.pathname}`)) && (!at.search || at.host === new URL(page).host);
}
