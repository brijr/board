import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { X } from "lucide-react";
import { cn } from "cn";
import { LINK_LIMITS, linksOf, typedLink } from "../../shared/links";
import { TASK_LIMITS } from "../../shared/tasks";
import type { Post, PostLink } from "../../shared/types";
import { LinkWords, linkListClass } from "./TaskLinks";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

export interface TaskText {
  title: string;
  instructions: string;
  links: PostLink[];
}

interface Draft extends TaskText {
  post: Post;
  /** What is in the box for one more link. */
  link: string;
  problem?: string;
}

const textOf = (p: Post): TaskText => ({ title: p.message, instructions: p.details ?? "", links: linksOf(p) });
const same = (a: TaskText, b: TaskText) =>
  a.title === b.title && a.instructions === b.instructions && a.links.map((l) => l.url).join("\n") === b.links.map((l) => l.url).join("\n");

/** With the link still in its box, or null when that isn't one. */
function finished({ title, instructions, links, link }: Draft): TaskText | null {
  const url = link.trim() ? typedLink(link) : null;
  if (link.trim() && !url) return null;
  const all = url && !links.some((l) => l.url === url) ? [...links, { url, name: null }] : links;
  return { title: title.trim(), instructions: instructions.trim(), links: all.slice(0, LINK_LIMITS.links) };
}

/**
 * Changing one of your own tasks. What you typed is saved when you leave in any other way than with
 * Cancel, so a swipe back loses nothing.
 */
export function useTaskEditor(onSave: (post: Post, text: TaskText) => void, onDone: (post: Post) => void) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [atNotes, setAtNotes] = useState(false);
  const latest = useRef(draft);
  latest.current = draft;
  /** What Board was last sent, or had to begin with. */
  const saved = useRef<TaskText | null>(null);
  const save = useRef(onSave);
  save.current = onSave;

  const send = (post: Post, text: TaskText) => {
    // Without a title it keeps the one it had
    const next = { ...text, title: text.title || saved.current!.title };
    if (same(next, saved.current!)) return;
    saved.current = next;
    save.current(post, next);
  };
  const keep = (d: Draft) => send(d.post, finished(d) ?? finished({ ...d, link: "" })!);

  const start = (post: Post, where: "title" | "notes") => {
    saved.current = textOf(post);
    setAtNotes(where === "notes");
    setDraft({ ...textOf(post), post, link: "" });
  };
  const change = (next: Partial<Draft>) => setDraft((d) => d && { ...d, problem: undefined, ...next });
  /** Leaves the editor, and keeps what is in it. */
  const leave = () => {
    if (latest.current) keep(latest.current);
    setDraft(null);
  };
  const cancel = () => {
    const d = latest.current;
    if (!d) return;
    send(d.post, textOf(d.post));
    flushSync(() => setDraft(null));
    onDone(d.post);
  };
  const submit = () => {
    const d = latest.current;
    if (!d) return;
    if (!finished(d)) return change({ problem: "That doesn’t look like a link." });
    flushSync(leave);
    onDone(d.post);
  };
  const addLink = () => {
    const text = latest.current?.link.trim() && finished(latest.current);
    if (text) change({ links: text.links, link: "" });
  };

  useEffect(() => {
    const onHidden = () => document.visibilityState === "hidden" && latest.current && keep(latest.current);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      if (latest.current) keep(latest.current);
    };
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit();
    }
    if (e.key === "Escape") {
      // Not the page it is on as well
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }
  };

  const fields = draft && (
    <div className="flex flex-col gap-3" onKeyDown={onKeyDown}>
      <Textarea
        aria-label="Task"
        autoFocus={!atNotes}
        value={draft.title}
        maxLength={TASK_LIMITS.ownTitle}
        onChange={(e) => change({ title: e.target.value.replace(/\n/g, " ") })}
        onFocus={atEnd}
        className="min-h-11 resize-none py-2.5 text-[17px] leading-6 font-medium"
      />
      <Textarea
        aria-label="Notes"
        placeholder="Notes"
        autoFocus={atNotes}
        value={draft.instructions}
        maxLength={TASK_LIMITS.instructions}
        onChange={(e) => change({ instructions: e.target.value })}
        onFocus={atEnd}
        className="min-h-24 resize-none"
      />
      {draft.links.length > 0 && (
        <ul aria-label="Links" className={linkListClass}>
          {draft.links.map((link) => (
            <li key={link.url} className="flex min-h-11 items-center gap-3 pl-3 text-[15px] leading-[21px]">
              <LinkWords link={link} />
              <button
                type="button"
                aria-label="Remove link"
                onClick={() => change({ links: draft.links.filter((l) => l !== link) })}
                className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
              >
                <X aria-hidden="true" className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {draft.links.length < LINK_LIMITS.links && (
        <div>
          <Input
            aria-label="Add a link"
            aria-invalid={draft.problem ? true : undefined}
            placeholder="Paste a link"
            inputMode="url"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            enterKeyHint="done"
            value={draft.link}
            onChange={(e) => change({ link: e.target.value })}
            onBlur={addLink}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              if (finished(draft)) addLink();
              else change({ problem: "That doesn’t look like a link." });
            }}
            className="h-11"
          />
          {draft.problem && (
            <p role="alert" className="mt-1.5 text-[13px] text-destructive">
              {draft.problem}
            </p>
          )}
        </div>
      )}
    </div>
  );

  const buttons = (className?: string) =>
    draft && (
      <div className={cn("flex items-center justify-end gap-2", className)}>
        <Button variant="ghost" className="h-11 px-4 sm:h-9" onClick={cancel}>
          Cancel
        </Button>
        <Button className="h-11 px-5 sm:h-9" onClick={submit}>
          Save
        </Button>
      </div>
    );

  return { editing: draft?.post.id ?? null, start, leave, fields, buttons };
}

/** To add to what is there, not to write before it. */
function atEnd(e: React.FocusEvent<HTMLTextAreaElement>) {
  const { value } = e.currentTarget;
  e.currentTarget.setSelectionRange(value.length, value.length);
}
