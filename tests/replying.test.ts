import { expect, test } from "bun:test";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { CardActions, ReplyField } from "../src/web/components/CardActions";
import { ReplyForm } from "../src/web/components/ReplyForm";
import { ReplySheet } from "../src/web/components/ReplySheet";
import { createDraftStore } from "../src/web/drafts";
import { writes, type Writable } from "../src/web/replying";

type Props = Record<string, any> & { children?: ReactNode };

/** Everything drawn in here that matches, in order. */
function all(node: ReactNode, wanted: (el: ReactElement<Props>) => boolean, found: ReactElement<Props>[] = []) {
  Children.forEach(node, (child) => {
    if (!isValidElement<Props>(child)) return;
    if (wanted(child)) found.push(child);
    all(child.props.children, wanted, found);
  });
  return found;
}

const text = (node: ReactNode): string =>
  Children.toArray(node).map((c) => (isValidElement<Props>(c) ? text(c.props.children) : String(c))).join("");

test("Reply opens a place to write, and Details stay as they were", () => {
  const pressed: string[] = [];
  const row = CardActions({ actor: "claude", onReply: () => pressed.push("reply"), onDetails: () => pressed.push("details") });
  const [reply, details] = all(row, (el) => el.type === "button");
  expect(text(reply!.props.children)).toBe("Reply to claude");
  expect(details!.props["aria-expanded"]).toBe(false);
  reply!.props.onClick();
  expect(pressed).toEqual(["reply"]);
  details!.props.onClick();
  expect(pressed).toEqual(["reply", "details"]);

  const card: Writable = { taps: true, sheet: false, replying: false, details: false, draft: "" };
  // In the card where there is room for it, with the details closed or open
  expect(writes(card)).toBe("button");
  expect(writes({ ...card, replying: true })).toBe("box");
  expect(writes({ ...card, details: true })).toBe("box");
  expect(writes({ ...card, draft: "Tomorrow" })).toBe("box");
  expect(writes({ ...card, taps: false })).toBe("box");
});

test("on a phone nothing you do to write an answer changes the card behind it", () => {
  for (const taps of [true, false]) {
    for (const replying of [true, false]) {
      for (const details of [true, false]) {
        for (const draft of ["", "Tomorrow"]) {
          expect(writes({ taps, sheet: true, replying, details, draft })).toBe(taps ? "button" : "field");
        }
      }
    }
  }
});

test("a draft outlives closing what you write it in, however you close it", () => {
  const drafts = createDraftStore("d", null);
  const did: string[] = [];
  const sheet = (open: boolean) =>
    ReplySheet({
      open, name: "docs", question: "Which page first?", label: "Reply to claude", value: drafts.read()["post:p1"] ?? "",
      onChange: (v) => drafts.set("post:p1", v),
      onSend: () => did.push("sent"),
      onClose: (byKey) => did.push(byKey ? "closed by key" : "closed"),
    });
  const form = (open: boolean) => all(sheet(open), (el) => el.type === ReplyForm)[0]!.props;
  expect(text(sheet(true))).toContain("docsWhich page first?");
  expect(form(true).label).toBe("Reply to claude");

  form(true).onChange("The CLI, then\nthe rest");
  for (const reason of ["swipe", "outside-press", "escape-key", "back"]) sheet(true).props.onOpenChange(false, { reason });
  expect(did).toEqual(["closed", "closed", "closed by key", "closed"]);
  expect(drafts.read()).toEqual({ "post:p1": "The CLI, then\nthe rest" });
  // Still in it while it goes, and there again when it comes back
  expect(form(false).value).toBe("The CLI, then\nthe rest");
  expect(form(true).value).toBe("The CLI, then\nthe rest");

  // The card shows that there is one, and tapping that opens it
  const again: string[] = [];
  const [button] = all(CardActions({ actor: "claude", draft: drafts.read()["post:p1"], onReply: () => again.push("open") }), (el) => el.type === "button");
  expect(text(button!.props.children)).toBe("Reply to claude, DraftThe CLI, then");
  button!.props.onClick();
  expect(again).toEqual(["open"]);
});

test("a card with nothing to tap shows its draft, which its arrow sends as before", () => {
  const did: string[] = [];
  const field = (draft: string) =>
    all(
      ReplyField({ label: "Reply to claude", draft, onReply: () => did.push("open"), onSend: () => did.push("send") }),
      (el) => el.type === "button"
    );
  const [open, send] = field("Tomorrow");
  expect(text(open!.props.children)).toBe("Reply to claude, draft: Tomorrow");
  open!.props.onClick();
  send!.props.onClick();
  expect(did).toEqual(["open", "send"]);
  expect(send!.props.disabled).toBe(false);
  expect(field("  \n")[1]!.props.disabled).toBe(true);
});
