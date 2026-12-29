import { answerTarget, type AnswerTarget } from "./answer";
import { plainText } from "./plain";
import type { NeedsYouItem } from "./types";

/** What a notification says. */
export interface AlertText {
  title: string;
  body: string;
}

const TITLE_MAX = 80;
const QUESTION_MAX = 240;
/** Shorter with answers under it, so a lock screen has room for both. */
const QUESTION_WITH_CHOICES_MAX = 150;
const CHOICES_MAX = 90;
const NO_WORDS = "Has a question for you.";

/** Cuts at a word, or between letters in one too long to keep whole. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const space = text.lastIndexOf(" ", max - 1);
  let kept = text.slice(0, space);
  if (space < max / 2) {
    kept = "";
    for (const { segment } of new Intl.Segmenter().segment(text)) {
      if (kept.length + segment.length >= max) break;
      kept += segment;
    }
  }
  return `${kept.replace(/[\s,;:.\u2013\u2014-]+$/u, "")}…`;
}

/** Characters that take no room but can reorder or hide the ones around them. Joiners hold emoji together. */
const clean = (text: string) => text.replace(/(?!\u200d)[\p{Cc}\p{Cf}]/gu, " ");

/** Markdown as a person would read it out, on one line. Code blocks and tables are left for the board. */
export function spoken(markdown: string): string {
  const blocks: string[] = [];
  let joins = false;
  const lines = markdown.replace(/```[\s\S]*?(?:```|$)/g, "\n\n").split("\n");
  for (const raw of lines) {
    const line = raw.replace(/^[\s>]+/, "");
    const plain = /^(?:\||(?:[-*_]\s*){3,}$)/.test(line)
      ? ""
      : clean(plainText(line.replace(/^(?:#{1,6}|[-*+])\s+(?:\[[ xX]\]\s+)?/, "")))
          .replace(/\[([^\]]+)\]\([^\s)]+\)/g, "$1")
          .replace(/(^|[^\p{L}\p{N}*_~])(\*\*?|__?|~~)(?=\S)([^*_~]*[^\s*_~])\2(?![\p{L}\p{N}*_~])/gu, "$1$3")
          .replace(/\s+/g, " ")
          .trim();
    const starts = /^(?:#{1,6}|[-*+]|\d+[.)])\s/.test(line);
    if (plain && joins && !starts) blocks.push(`${blocks.pop()} ${plain}`);
    else if (plain) blocks.push(plain);
    // A heading ends with its line
    joins = Boolean(plain) && !line.startsWith("#");
  }
  return blocks.map((b, i) => (i < blocks.length - 1 && !/[.!?:;,…]$/.test(b) ? `${b}.` : b)).join(" ");
}

/** What T3 is asking to be allowed to do. Its own words can be a whole command, with anything in it. */
function approval(kind: string): string {
  if (/input|question|elicit/i.test(kind)) return `${NO_WORDS} Open Board to answer it.`;
  const wants = /command|exec|shell|bash|terminal/i.test(kind)
    ? "Asks to run a command."
    : /read/i.test(kind)
      ? "Asks to read files."
      : /file|edit|write|patch/i.test(kind)
        ? "Asks to change files."
        : "Asks for your approval.";
  return `${wants} Open Board to review it.`;
}

/** Says where a question is, not what it asks. */
function where(item: NeedsYouItem): AlertText {
  const what =
    item.kind === "post" && item.state === "blocked"
      ? "Blocked"
      : item.kind === "t3-request" && item.requestKind !== "waiting"
        ? "Approval"
        : "Needs you";
  const topic = item.title !== item.repo && item.title !== item.actor ? item.title : null;
  const body = [item.repo, topic ?? item.actor].filter(Boolean).join(" · ");
  return { title: `Board · ${what}`, body: body.slice(0, 200) };
}

/** Who asks and what, with the answers when they fit. Without `showQuestion` it only says where. */
export function alertText(item: NeedsYouItem, showQuestion = true): AlertText {
  if (!showQuestion) return where(item);
  const who = item.kind === "post" ? item.actor : item.title;
  const names = [item.repo, who].flatMap((n) => (n && spoken(n)) || []);
  const name = names[0] === names[1] ? names[0]! : names.join(": ");
  const title = cut(name, TITLE_MAX) || "Board";

  if (item.kind === "t3-request" && item.requestKind !== "waiting") {
    return { title, body: approval(item.requestKind) };
  }
  const answers = "choices" in item ? item.choices.map(spoken).filter(Boolean).join(" / ") : "";
  const fits = answers !== "" && answers.length <= CHOICES_MAX;
  const question = cut(spoken(item.message) || NO_WORDS, fits ? QUESTION_WITH_CHOICES_MAX : QUESTION_MAX);
  return {
    title: item.state === "blocked" ? `${title} is blocked` : title,
    body: fits ? `${question}\n${answers}` : question,
  };
}

/** Several questions in one notification: how many, and which projects they are about. */
export function quietText(items: NeedsYouItem[], night: boolean): AlertText {
  const projects = new Map<string, number>();
  for (const { repo } of items) if (repo) projects.set(repo, (projects.get(repo) ?? 0) + 1);
  const names = [...projects].sort(([, a], [, b]) => b - a).map(([name]) => cut(spoken(name), 40));
  const more = names.length > 3 ? names.splice(3).length : 0;
  const last = more > 0 ? `${more} more` : names.length > 1 ? names.pop() : null;
  return {
    title: `${items.length} questions from ${night ? "the night" : "your quiet hours"}`,
    body: names.length > 0 ? [names.join(", "), last].filter(Boolean).join(" and ") : "Tap to answer them.",
  };
}

/** How a question can be answered from its notification. */
export interface AlertAnswers {
  to: AnswerTarget;
  /** One button each. Any question also takes words. */
  choices: string[];
  /** Only once the phone knows it is you: the answer goes straight into a T3 thread. */
  unlock: boolean;
}

/**
 * Null when it can only be answered on the board: approvals are given in T3, and a question
 * that isn't shown can't be answered.
 */
export function alertAnswers(item: NeedsYouItem, showQuestion = true): AlertAnswers | null {
  const t3 = item.kind === "t3-request";
  if (!showQuestion || (t3 && item.requestKind !== "waiting")) return null;
  // A button is one answer, so a question that takes several is answered in words
  const several = item.kind === "post" && item.multiSelect;
  return { to: answerTarget(item), choices: t3 || several ? [] : item.choices, unlock: t3 };
}
