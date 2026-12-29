import { useEffect, useState } from "react";
import { ArrowUp } from "lucide-react";
import { cn } from "cn";
import { haptic } from "../haptics";
import { dropNotice, useTopNotice } from "../notices";
import { Button } from "./ui/button";

const SHOW_MS = 4000;
/** What went wrong takes longer to read. */
const BAD_MS = 9000;
/** Opening Board or coming back to it is without a connection for a moment, and that isn't worth saying. */
const OFFLINE_MS = 500;

interface HeaderLineProps {
  offline: boolean;
  /** Why there is no connection, when Board itself said so. */
  closed: string | null;
  onRetry: () => void;
  /** What came in above where you had scrolled to, in words. */
  news: string | null;
  onNews: () => void;
  /** Goes to where the page says what didn't get there. */
  onLost: () => void;
}

/** The one line in the header where Board says something. On a phone it takes the place of the name. */
export function HeaderLine({ offline: isOffline, closed, onRetry, news, onNews, onLost }: HeaderLineProps) {
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (!isOffline) return setOffline(false);
    const timer = setTimeout(() => setOffline(true), OFFLINE_MS);
    return () => clearTimeout(timer);
  }, [isOffline]);

  const top = useTopNotice();
  const notice = top?.kind === "update" && (offline || news) ? undefined : top;
  const { id, kind, text, bad, about } = notice ?? {};
  const action = notice?.action ?? (kind === "lost" ? { label: "Show", run: onLost } : null);

  useEffect(() => {
    if (kind !== "said") return;
    const timer = setTimeout(() => dropNotice(id!), bad ? BAD_MS : SHOW_MS);
    return () => clearTimeout(timer);
  }, [id, kind, bad]);

  return (
    <>
      <p role="status" className={cn("mb-px min-w-0", notice && "ml-1")}>
        {notice && (
          <span
            key={id}
            data-line=""
            className={cn(
              "line-clamp-2 text-[13px] leading-4 text-pretty wrap-anywhere animate-in fade-in",
              bad ? "text-destructive" : "text-muted-foreground"
            )}
          >
            {text}
          </span>
        )}
      </p>
      {action && (
        <Button
          variant="ghost"
          size="xs"
          className="relative top-px shrink-0 text-[13px] sm:-mr-2 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-1 pointer-coarse:after:-inset-y-3"
          aria-label={about && `${action.label}, ${about}`}
          onClick={action.run}
        >
          {action.label}
        </Button>
      )}
      {!notice && offline && (
        <span
          {...(closed ? { "data-line": "" } : { "data-offline": "" })}
          className="ml-1 flex min-w-0 items-center gap-1 truncate text-[13px] text-muted-foreground animate-in fade-in sm:-mr-2"
          role="status"
        >
          {/* On the narrowest phones the light says it alone */}
          {closed ? (
            <span className="line-clamp-2 leading-4 text-pretty whitespace-normal">{closed}</span>
          ) : (
            <span className="truncate max-[359px]:sr-only">Reconnecting…</span>
          )}
          <Button variant="ghost" size="xs" onClick={onRetry}>
            Retry
          </Button>
        </span>
      )}
      {!notice && !offline && news && (
        <button
          type="button"
          data-line=""
          onClick={() => {
            haptic("light");
            onNews();
          }}
          className="relative ml-1 flex h-7 shrink-0 items-center gap-1 rounded-full bg-foreground pr-3 pl-2 text-[13px] font-medium whitespace-nowrap text-background tabular-nums outline-none animate-in fade-in transition-[scale] duration-(--duration-state) after:absolute after:-inset-x-1 after:-inset-y-2 active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <ArrowUp aria-hidden="true" className="size-3.5" />
          {news}
        </button>
      )}
    </>
  );
}
