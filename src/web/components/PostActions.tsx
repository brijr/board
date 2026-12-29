import React from "react";
import { MessageCircle } from "lucide-react";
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
  className?: string;
}

/** What you can do with a post without opening it, in one low row. */
export function PostActions({ actor, comments, draft, onComment, link, className }: PostActionsProps) {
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
    </div>
  );
}
