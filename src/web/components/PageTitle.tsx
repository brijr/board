import React from "react";
import { ChevronLeft } from "lucide-react";
import { cn } from "cn";
import { Button } from "./ui/button";

interface PageTitleProps extends React.ComponentProps<"h1"> {
  /** Leaves the page. */
  onBack?: () => void;
  /** The page it was opened from. Without one that is the board, for which phones have the tab bar. */
  from?: string;
}

/** The name of a page that takes the board's place. */
export function PageTitle({ onBack, from, children, className, ...props }: PageTitleProps) {
  return (
    <div className="flex items-start gap-2">
      {onBack && (
        // As high as the first line of the name, whatever size that is read at
        <div className={cn("flex h-lh shrink-0 items-center text-[24px] leading-8", from ? "-ml-[13px] sm:-ml-2" : "-ml-2 max-sm:hidden")}>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={from ? `Back to ${from}` : "Back to the board"}
            onClick={onBack}
          >
            <ChevronLeft aria-hidden="true" className={from ? "size-6 sm:size-5" : "size-5"} />
          </Button>
        </div>
      )}
      <h1
        className={cn("scroll-mt-16 text-[24px] leading-8 font-bold tracking-[-0.02em]", from ? "-ml-1" : "sm:-ml-1", className)}
        {...props}
      >
        {children}
      </h1>
    </div>
  );
}
