import React from "react";
import { Bookmark, MessageCircle } from "lucide-react";
import { cn } from "cn";
import { formatCount } from "../utils";

/** Small to look at, and a whole finger wide and high. What it reaches over in the post opens the post, so nothing is in its way. */
export const postAction =
  "pointer-events-auto relative inline-flex h-5 min-w-0 items-center gap-1.5 rounded-sm text-[13px] leading-5 text-muted-foreground transition-[color,scale] duration-(--duration-state) ease-(--easing-state) outline-none after:absolute after:-top-3.5 after:-bottom-2.5 hover:text-foreground active:scale-[0.92] active:text-foreground motion-reduce:active:scale-100 focus-visible:ring-3 focus-visible:ring-ring/50";

const actionIcon = "size-[18px] shrink-0";

interface PostActionsProps {
  /** Whose post it is. */
  actor: string;
  comments: number;
  /** You began to write here and haven't sent it. */
  draft: boolean;
  onComment: (e: React.MouseEvent<HTMLElement>) => void;
  /** Where the post leads, when it has no room of its own for that. */
  link?: React.ReactNode;
  /** Whether it is on your own list. */
  saved: boolean;
  /** Puts it there or takes it off. Without it, this board isn't yours to change. */
  onSave?: () => void;
  className?: string;
}

/** The bookmark is narrower than its icon, so this puts its own side on the edge. */
export const atEdge = "-mr-[3px] after:-right-2 after:-left-[18px]";

interface SaveButtonProps {
  actor: string;
  saved: boolean;
  onSave: () => void;
  /** Says so in a word, where the header can't. */
  worded?: boolean;
  className?: string;
}

/** Keeps a post for later, as a task of your own. Filled in when it is there. */
export function SaveButton({ actor, saved, onSave, worded, className }: SaveButtonProps) {
  return (
    <button
      type="button"
      data-own=""
      data-save=""
      aria-pressed={saved}
      aria-label={`Save ${actor}’s post to Tasks`}
      onClick={onSave}
      className={cn(postAction, "shrink-0", saved && "text-foreground", className)}
    >
      <Bookmark
        aria-hidden="true"
        className={cn(actionIcon, "transition-[fill] duration-(--duration-state) ease-(--easing-state)", saved ? "fill-current" : "fill-transparent")}
        strokeWidth={1.75}
      />
      {worded && <span>{saved ? "Saved" : "Save"}</span>}
    </button>
  );
}

/** What you can do with a post without opening it, in one low row. */
export function PostActions({ actor, comments, draft, onComment, link, saved, onSave, className }: PostActionsProps) {
  const label = [
    `Comment on ${actor}’s post`,
    comments > 0 && `${formatCount(comments)} ${comments === 1 ? "comment" : "comments"}`,
    draft && "has a draft",
  ];
  return (
    <div data-post-actions="" className={cn("flex h-5 items-center gap-3", className)}>
      <button
        type="button"
        data-own=""
        data-open-reply=""
        aria-label={label.filter(Boolean).join(", ")}
        onClick={onComment}
        className={cn(postAction, "-ml-px min-w-8 shrink-0 after:-left-3 after:-right-1.5")}
      >
        <MessageCircle aria-hidden="true" className={actionIcon} strokeWidth={1.75} />
        {comments > 0 && <span className="tabular-nums">{formatCount(comments)}</span>}
        {draft && <span className="font-medium text-foreground">Draft</span>}
      </button>
      {link}
      {onSave && <SaveButton actor={actor} saved={saved} onSave={onSave} className={cn("ml-auto", atEdge)} />}
    </div>
  );
}
