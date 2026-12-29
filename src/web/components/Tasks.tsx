import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ChevronDown } from "lucide-react";
import { cn } from "cn";
import { linksOf, shortAddresses } from "../../shared/links";
import { DONE, isOwnTask, lastWord, NOT_DONE, STILL_NEEDED, TASK_LIMITS, YOU_DO_IT } from "../../shared/tasks";
import type { Post } from "../../shared/types";
import { newSendKey } from "../api";
import type { Outgoing } from "../drafts";
import { useDrafts, useIsPhone, useShiftGuard, type Acting, type Send } from "../hooks";
import { useReplies } from "../replies";
import { addId, checkId, checkTarget, editId } from "../taskList";
import { aboutWhat, ago, answeredLabel, t3LinkProps, unreachableNote } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Gallery } from "./Gallery";
import { Meta } from "./Icons";
import { LinkedPost } from "./LinkedPost";
import { Markdown, plainText } from "./Markdown";
import { PageTitle } from "./PageTitle";
import { postText } from "./Post";
import { PostPage } from "./PostPage";
import { replyParts } from "./PostParts";
import { ReplyForm } from "./ReplyForm";
import { RexTarget } from "./RexTarget";
import { listClass, rowClass } from "./Row";
import { TaskLinks } from "./TaskLinks";
import { useTaskEditor } from "./TaskEditor";
import { Thread } from "./Thread";
import { CollapsiblePanel } from "@ui-sdk/react/collapsible";
import { Button } from "./ui/button";
import { Collapsible, CollapsibleTrigger } from "./ui/collapsible";

/** One you checked off stays in its place this long, so you can go on down the list, or change your mind. */
const STAY_MS = 2000;
/** Board keeps this many of the ones that are done at hand. */
const DONE_KEPT = 30;

type Part = "open" | "done";

interface TasksProps {
  open: Post[];
  done: Post[];
  /** Among what a search found, without the field to add one. */
  searching?: boolean;
  /** The one whose details show. */
  openId: string | null;
  onOpen: (postId: string | null) => void;
  /** Only to look at, for who sees a part of the board. */
  readOnly: boolean;
  send: Send;
  takeBack: (id: string) => boolean;
  /** Sends what can still be taken back. */
  sendNow: (id: string) => Promise<void>;
  /** What you did a moment ago, which Board may not have yet. */
  acting: ReadonlyMap<string, Acting>;
  /** What you did here waits for a connection. */
  waiting: Outgoing[];
  onRefresh: () => void;
  /** Goes to a question that is still open. */
  onAnswer: (postId: string) => void;
  onBack?: () => void;
}

/** What only you can do: your own notes to yourself, and what agents left for you. */
export function Tasks(props: TasksProps) {
  const { open, done, searching = false, openId, onOpen, readOnly, send, takeBack, sendNow, acting, waiting, onRefresh, onAnswer, onBack } = props;
  const phone = useIsPhone();
  const animateLayout = useAnimateLayout();
  const root = useRef<HTMLDivElement>(null);
  const [showDone, setShowDone] = useState(false);
  const [linked, setLinked] = useState<string | null>(null);
  const replies = useReplies("bodo:drafts:tasks", onRefresh);
  const editor = useTaskEditor(
    (p, { title, instructions, links }) =>
      send({
        id: editId(p.id),
        to: { kind: "task", change: "edit", postId: p.id, instructions, links },
        text: title,
        label: answeredLabel(title, "Changed"),
        about: aboutWhat(null, title),
        atOnce: true,
      }),
    // The fields had the focus, and a page keeps it by itself
    (p) => root.current?.querySelector<HTMLElement>(`[data-motion="t:${p.id}"][data-open]`)?.focus({ preventScroll: true })
  );

  // The one you opened or just checked off stays where it was for now
  const [held, setHeld] = useState<ReadonlyMap<string, { in: Part; at: string }>>(new Map());
  const partOf = (p: Post): Part => held.get(p.id)?.in ?? (p.resolvedAt ? "done" : "open");
  const doneAt = (p: Post) => held.get(p.id)?.at || p.resolvedAt || "";
  const all = [...open, ...done];
  const listed = {
    open: all.filter((p) => partOf(p) === "open").sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    done: all.filter((p) => partOf(p) === "done").sort((a, b) => doneAt(b).localeCompare(doneAt(a))),
  };
  const hold = (p: Post) => setHeld((h) => new Map(h).set(p.id, { in: partOf(p), at: doneAt(p) }));

  useEffect(() => {
    if (![...held.keys()].some((id) => id !== openId)) return;
    const timer = setTimeout(() => {
      const rows = () => [...(root.current?.querySelectorAll<HTMLElement>("[data-nav-item]") ?? [])];
      const row = document.activeElement?.closest<HTMLElement>("[data-nav-item]");
      const at = row ? rows().indexOf(row) : -1;
      const focusVisible = Boolean(row?.querySelector(":focus-visible") ?? row?.matches(":focus-visible"));
      animateLayout(() => setHeld((h) => new Map([...h].filter(([id]) => id === openId))));
      // It took the focus with it, so the one after it gets that
      if (at >= 0 && !row!.isConnected) (rows()[at] ?? rows().at(-1))?.focus({ preventScroll: true, focusVisible } as FocusOptions);
    }, STAY_MS);
    return () => clearTimeout(timer);
  }, [held, openId, animateLayout]);

  const visible = [...listed.open, ...(showDone || searching ? listed.done : [])];
  const guard = useShiftGuard(visible.map((p) => p.id));

  const setOpen = (p: Post, next: boolean) => {
    const change = () => {
      if (next) hold(p);
      else editor.leave();
      onOpen(next ? p.id : null);
    };
    if (phone) change();
    else animateLayout(change);
  };
  /** On a phone the details cover the header, which has the Undo. */
  const leavePage = () => {
    if (!phone || !openId) return;
    editor.leave();
    onOpen(null);
  };

  const about = (p: Post) => aboutWhat(isOwnTask(p) ? null : p.repo, plainText(p.message));

  function toggle(p: Post, e?: React.MouseEvent) {
    // Something came in above it, and the tap was for the one that was there. A key has a detail of 0
    if (readOnly || (e && e.detail !== 0 && guard.justShifted())) return;
    hold(p);
    // Nobody has heard of the last tap yet, so it never was
    if (takeBack(checkId(p.id))) return leavePage();
    const title = plainText(p.message);
    send(
      p.resolvedAt
        ? { id: checkId(p.id), to: { kind: "task", change: "reopen", postId: p.id }, text: "", label: answeredLabel(title, "Put back"), about: about(p) }
        : { id: checkId(p.id), to: checkTarget(p, acting, replies.writtenOn(p.id)), text: DONE, label: answeredLabel(title, "Checked off"), about: about(p) }
    );
    leavePage();
  }

  function handBack(p: Post) {
    hold(p);
    send({
      id: checkId(p.id),
      to: checkTarget(p, acting, replies.writtenOn(p.id)),
      text: YOU_DO_IT,
      label: `Told ${p.agent} to do it`,
      about: about(p),
    });
    leavePage();
  }

  function remove(p: Post) {
    const go = () =>
      send({
        id: checkId(p.id),
        to: { kind: "task", change: "delete", postId: p.id },
        text: "",
        label: answeredLabel(plainText(p.message), "Deleted"),
        about: about(p),
      });
    if (phone) {
      onOpen(null);
      return go();
    }
    animateLayout(() => {
      onOpen(null);
      go();
    });
  }

  /** What you did to it just before goes first, or Board would turn down one of the two. */
  const write = (p: Post, text: string) => void replies.sendReply(p, text, false, () => sendNow(checkId(p.id)));

  const replyForm = (p: Post) => (
    <ReplyForm
      label={`Reply to ${p.agent}`}
      placeholder={`Reply to ${p.agent}…`}
      value={replies.drafts[p.id] ?? ""}
      onChange={(v) => replies.setDraft(p.id, v)}
      onSend={() => write(p, replies.drafts[p.id] ?? "")}
      busy={replies.busyId === p.id}
      error={replies.errors[p.id]}
    />
  );

  function details(shown: Post, asPage: boolean) {
    const p = replies.latest(shown);
    const own = isOwnTask(p);
    if (editor.editing === p.id) {
      return (
        <>
          {editor.fields}
          {!asPage && editor.buttons("mt-4")}
        </>
      );
    }
    const canEdit = own && !readOnly;
    const links = linksOf(p);
    const said = p.replies.filter((r) => !(r.source === "human" && (r.message === DONE || r.message === NOT_DONE)));
    const asked = lastWord(p)?.message === STILL_NEEDED ? lastWord(p)!.createdAt : null;
    const edit = (where: "title" | "notes") => {
      const start = () => editor.start(p, where);
      if (asPage) flushSync(start);
      else animateLayout(start);
    };
    const quiet = "text-muted-foreground max-sm:h-11 max-sm:px-4";
    return (
      <div className="flex flex-col items-start gap-4">
        {p.details && <Markdown text={p.details} className={cn(postText, "w-full")} />}
        {p.images.length > 0 && (
          <div className="w-full min-w-0">
            <Gallery images={p.images} />
          </div>
        )}
        {links.length > 0 && (
          <div className="w-full">
            <TaskLinks links={links} onPost={setLinked} />
          </div>
        )}
        {canEdit && !p.details && (
          <button
            type="button"
            onClick={() => edit("notes")}
            className="relative rounded-sm text-[15px] leading-[21px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3"
          >
            {links.length > 0 ? "Add notes" : "Add notes or a link"}
          </button>
        )}
        <div className="flex flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">
          <Meta
            parts={[
              `Added by ${own ? "you" : p.agent} ${ago(p.createdAt)}`,
              !own && p.repo,
              p.resolvedAt && `Checked off ${ago(p.resolvedAt)}`,
            ]}
          />
        </div>
        {p.rexBlock && <RexTarget target={p} />}
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" className={quiet} onClick={() => edit("title")}>
              Edit
            </Button>
            <Button variant="outline" size="sm" className={quiet} onClick={() => remove(p)}>
              Delete
            </Button>
          </div>
        )}
        {!own && !readOnly && !p.resolvedAt && (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" className={quiet} onClick={() => handBack(p)}>
              {YOU_DO_IT}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={quiet}
              disabled={asked !== null || replies.busyId === p.id}
              onClick={() => write(p, STILL_NEEDED)}
            >
              {asked ? `Asked ${ago(asked)}` : STILL_NEEDED}
            </Button>
            {!asPage && p.t3Url && (
              <Button variant="outline" size="sm" className={quiet} render={<a {...t3LinkProps(p.t3Url)} />}>
                Open T3
              </Button>
            )}
          </div>
        )}
        {said.length > 0 && (
          <div className="w-full">
            <Thread still>{replyParts(said)}</Thread>
          </div>
        )}
        {!own && !readOnly && !asPage && <div className="w-full">{replyForm(p)}</div>}
        {!own && !readOnly && p.unreachable && !p.resolvedAt && (
          <p className="text-[13px] leading-5 text-pretty text-muted-foreground">{unreachableNote("reply")}</p>
        )}
      </div>
    );
  }

  const row = (p: Post) => (
    <TaskRow
      key={p.id}
      task={p}
      open={!phone && openId === p.id}
      editing={editor.editing === p.id}
      readOnly={readOnly}
      onToggle={(e) => toggle(p, e)}
      onOpenChange={(next) => setOpen(p, next)}
    >
      {!phone && openId === p.id && details(p, false)}
    </TaskRow>
  );

  // The one you opened, even if an agent has taken it back meanwhile
  const last = useRef<Post | null>(null);
  const opened = all.find((p) => p.id === openId);
  if (opened) last.current = opened;
  const paged = phone ? last.current : null;
  const editing = paged !== null && editor.editing === paged.id;
  const page = paged && (
    <PostPage
      open={openId !== null}
      onClose={() => {
        editor.leave();
        onOpen(null);
      }}
      title="Task"
      action={
        paged.t3Url && !isOwnTask(paged) ? (
          <Button variant="ghost" className="h-11 px-3 text-[15px]" render={<a {...t3LinkProps(paged.t3Url)} />}>
            Open T3
          </Button>
        ) : undefined
      }
      reply={editing ? editor.buttons() : isOwnTask(paged) || readOnly ? undefined : replyForm(paged)}
      sent={replies.sent}
    >
      {!editing && (
        <div className="mb-3 flex items-start">
          <Check task={paged} labelledBy="task-title" readOnly={readOnly} onToggle={() => toggle(paged)} className="-mt-2 -ml-[11px] shrink-0" />
          <div id="task-title" className="min-w-0 flex-1 pt-px text-[17px] leading-6 font-medium text-pretty">
            <Markdown text={paged.message} />
          </div>
        </div>
      )}
      {details(paged, true)}
    </PostPage>
  );

  const overlays = (
    <>
      {page}
      <LinkedPost postId={linked} onClose={() => setLinked(null)} onAnswer={onAnswer} />
    </>
  );

  if (searching) {
    return (
      <>
        {overlays}
        {visible.length > 0 && (
          <section ref={root} aria-label="Tasks" className={cn("feed-part", listClass)}>
            {visible.map(row)}
          </section>
        )}
      </>
    );
  }

  return (
    <div ref={root}>
      {overlays}
      <PageTitle onBack={onBack}>Tasks</PageTitle>
      {!readOnly && (
        <AddTask
          onAdd={(text) => {
            const key = newSendKey();
            guard.expect();
            const add = () =>
              send({ id: addId(key), key, to: { kind: "task", change: "add" }, text, label: answeredLabel(text, "Added"), about: "", atOnce: true });
            animateLayout(add);
          }}
        />
      )}
      {waiting.length > 0 && (
        <p data-motion="tasks-waiting" role="status" className="mt-2 text-[13px] leading-5 text-muted-foreground">
          {`${waiting.length === 1 ? "1 change sends" : `${waiting.length} changes send`} when you’re back online`}
        </p>
      )}
      {listed.open.length > 0 ? (
        <section aria-label="To do" className={cn("mt-2", listClass)}>
          {listed.open.map(row)}
        </section>
      ) : (
        <p data-motion="tasks-none" className="py-5 text-[15px] leading-[21px] text-muted-foreground">
          Nothing to do right now.
        </p>
      )}
      {listed.done.length > 0 && (
        <section aria-label="Completed" className={cn("mt-3", listClass)}>
          <h2 data-motion="tasks-done">
            <button
              type="button"
              aria-expanded={showDone}
              onClick={() => {
                guard.expect();
                animateLayout(() => setShowDone(!showDone));
              }}
              className="flex min-h-11 w-full items-center gap-1.5 px-3 text-left text-[15px] leading-[21px] font-semibold text-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:rounded-lg"
            >
              Completed
              {listed.done.length < DONE_KEPT && (
                <span className="font-normal text-muted-foreground tabular-nums">{listed.done.length}</span>
              )}
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  "ml-auto size-4 text-muted-foreground transition-transform duration-(--duration-state) ease-(--easing-state)",
                  showDone && "rotate-180"
                )}
              />
            </button>
          </h2>
          {showDone && listed.done.map(row)}
          {showDone && listed.done.length >= DONE_KEPT && (
            <p data-motion="tasks-more" className="px-3 py-3 pl-11 text-[13px] leading-5 text-muted-foreground">
              {`Only the last ${DONE_KEPT} show here. Search finds the rest.`}
            </p>
          )}
        </section>
      )}
    </div>
  );
}

/** Writes one down after the other. */
function AddTask({ onAdd }: { onAdd: (text: string) => void }) {
  const [drafts, setDraft] = useDrafts("bodo:drafts:task");
  const value = drafts.new ?? "";
  return (
    <div data-motion="task-add" className="mt-3">
      <ReplyForm
        label="Add a task"
        placeholder="Add a task"
        verb="Add"
        large
        maxLength={TASK_LIMITS.ownTitle}
        value={value}
        onChange={(v) => setDraft("new", v)}
        onSend={() => {
          setDraft("new", "");
          onAdd(value.trim());
        }}
      />
    </div>
  );
}

interface CheckProps {
  task: Post;
  labelledBy: string;
  readOnly: boolean;
  onToggle: (e: React.MouseEvent) => void;
  className?: string;
}

/** The box you tap when it is done. */
function Check({ task, labelledBy, readOnly, onToggle, className }: CheckProps) {
  const checked = task.resolvedAt !== null;
  // Only one you just checked is drawn, not a list of them that was there already
  const was = useRef(checked);
  const drawn = useRef(false);
  if (checked !== was.current) drawn.current = checked;
  useLayoutEffect(() => {
    was.current = checked;
  });
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-disabled={readOnly || undefined}
      data-done=""
      onClick={onToggle}
      className={cn(
        "group/check relative flex size-11 items-center justify-center rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset",
        readOnly && "cursor-default",
        className
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "flex size-[22px] items-center justify-center rounded-full border-[1.5px] transition-[background-color,border-color,scale] duration-(--duration-state) ease-(--easing-state)",
          !readOnly && "group-active/check:scale-90 motion-reduce:group-active/check:scale-100",
          checked ? "border-foreground bg-foreground text-background" : "border-foreground/35",
          !checked && !readOnly && "group-hover/check:border-foreground/70"
        )}
      >
        {checked && (
          <svg viewBox="0 0 16 16" className="size-3.5" fill="none">
            <path
              d="M3.25 8.5L6.5 11.75L12.75 4.75"
              stroke="currentColor"
              strokeWidth="2.25"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={cn(drawn.current && "board-check-path")}
            />
          </svg>
        )}
      </span>
    </button>
  );
}

interface TaskRowProps {
  task: Post;
  /** Its details show under it, which they do on a wider screen. */
  open: boolean;
  /** Its title is in a field in the details. */
  editing: boolean;
  readOnly: boolean;
  onToggle: (e: React.MouseEvent) => void;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}

/** A box and a title, and nothing else. */
function TaskRow({ task, open, editing, readOnly, onToggle, onOpenChange, children }: TaskRowProps) {
  const id = useId();
  const done = task.resolvedAt !== null;
  return (
    <Collapsible
      data-motion={`t:${task.id}`}
      data-nav-item=""
      tabIndex={-1}
      open={open}
      onOpenChange={onOpenChange}
      className={rowClass}
    >
      <div className="relative grid grid-cols-[2.75rem_minmax(0,1fr)]">
        {/* Covers the row; its box and links sit above it */}
        <CollapsibleTrigger
          data-toggle=""
          aria-labelledby={id}
          className="absolute inset-0 outline-none sm:rounded-lg focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
        />
        <Check task={task} labelledBy={id} readOnly={readOnly} onToggle={onToggle} />
        <div className={cn("pointer-events-none relative min-w-0 py-[11.5px] pr-3", open && editing && "hidden")}>
          <div
            id={id}
            className={cn(
              postText,
              "wrap-anywhere transition-colors duration-(--duration-state)",
              !open && "line-clamp-2",
              open && "font-medium [&_a]:pointer-events-auto",
              done && !open && "text-muted-foreground line-through decoration-foreground/30"
            )}
          >
            {open ? <Markdown text={task.message} /> : shortAddresses(plainText(task.message))}
          </div>
        </div>
      </div>
      {open && (
        <CollapsiblePanel>
          <div className={cn("pt-1 pr-3 pb-5 pl-11", editing && "-mt-10")}>{children}</div>
        </CollapsiblePanel>
      )}
    </Collapsible>
  );
}
