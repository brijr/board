import React from "react";
import { AlignLeft, ArrowUp, MessageCircle } from "lucide-react";
import { cn } from "cn";

export const quietAction =
  "relative inline-flex items-center gap-1 self-start rounded-sm text-[13px] leading-5 text-foreground/75 transition-[color,scale] duration-(--duration-state) ease-(--easing-state) outline-none hover:text-foreground active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3";

const firstLine = (draft: string) => draft.trim().split("\n", 1)[0]!;

interface CardActionsProps {
  actor: string;
  /** What you began to write, when the box for it is closed. */
  draft?: string;
  /** Opens a box to write in, and nothing else. */
  onReply?: (e: React.MouseEvent<HTMLElement>) => void;
  /** Unfolds what is behind the question, and nothing else. */
  onDetails?: () => void;
  className?: string;
}

/** Quiet things to tap under the answers. */
export function CardActions({ actor, draft = "", onReply, onDetails, className }: CardActionsProps) {
  return (
    <div className={cn("flex items-center gap-4", className)}>
      {onReply && (
        <button type="button" data-open-reply="" onClick={onReply} className={cn(quietAction, "min-w-0")}>
          <MessageCircle aria-hidden="true" className="size-[18px] shrink-0" strokeWidth={1.75} />
          {draft.trim() ? (
            <>
              <span className="sr-only">{`Reply to ${actor}, `}</span>
              <span className="shrink-0 font-medium text-foreground">Draft</span>
              <span className="truncate">{firstLine(draft)}</span>
            </>
          ) : (
            <>
              Reply
              <span className="sr-only">{` to ${actor}`}</span>
            </>
          )}
        </button>
      )}
      {onDetails && (
        <button type="button" data-toggle="" aria-expanded={false} onClick={onDetails} className={cn(quietAction, "shrink-0")}>
          <AlignLeft aria-hidden="true" className="size-[18px]" strokeWidth={1.75} />
          Details
          <span className="sr-only">{` from ${actor}`}</span>
        </button>
      )}
    </div>
  );
}

interface ReplyFieldProps {
  label: string;
  draft: string;
  onReply: (e: React.MouseEvent<HTMLElement>) => void;
  /** Sends the draft as it is. */
  onSend: () => void;
  notice?: string;
}

/** Looks like the box you write in, and opens it. */
export function ReplyField({ label, draft, onReply, onSend, notice }: ReplyFieldProps) {
  const text = firstLine(draft);
  return (
    <div>
      <div className="relative max-w-md">
        <button
          type="button"
          data-open-reply=""
          onClick={onReply}
          className="flex min-h-11 w-full items-center rounded-xl border border-foreground/12 bg-card py-1.5 pr-12 pl-4 text-left text-base leading-[22px] outline-none active:bg-foreground/[0.03] focus-visible:ring-3 focus-visible:ring-ring/50 dark:border-white/12"
        >
          <span className="sr-only">{text ? `${label}, draft: ` : label}</span>
          <span aria-hidden={!text} className={cn("min-w-0 truncate", !text && "text-muted-foreground/75")}>
            {text || "Reply…"}
          </span>
        </button>
        <button
          type="button"
          aria-label="Send"
          disabled={!text}
          onClick={onSend}
          className={cn(
            "absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
            !text && "pointer-events-none"
          )}
        >
          <span
            className={cn(
              "flex size-7 items-center justify-center rounded-full",
              text ? "bg-foreground text-background" : "bg-foreground/[0.07] text-muted-foreground/50 dark:bg-white/[0.08]"
            )}
          >
            <ArrowUp aria-hidden="true" className="size-3.5" strokeWidth={2.25} />
          </span>
        </button>
      </div>
      {notice && (
        <p className="mt-1.5 text-xs text-success" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
