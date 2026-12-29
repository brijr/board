import React from "react";
import { cn } from "cn";

/** What letting go of a card will do, in the room it leaves behind. Fills in once it will. */
export function PullLabel({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute left-3 -translate-y-1/2 rounded-full px-3 py-1.5 text-[13px] leading-5 font-medium text-muted-foreground select-none",
        "transition-[color,background-color] duration-(--duration-state) ease-(--easing-state) data-ready:bg-foreground data-ready:text-background",
        className
      )}
      {...props}
    />
  );
}
