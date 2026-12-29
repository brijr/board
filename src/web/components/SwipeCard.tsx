import React, { useRef, useState } from "react";
import { Clock } from "lucide-react";
import { cn } from "cn";
import { haptic } from "../haptics";
import { dismisses, mayPull, middleInSight, pullOf } from "../pull";
import { PullLabel } from "./PullLabel";

interface SwipeCardProps {
  /** To the left. Missing when it is already for later. */
  onLater?: () => void;
  /** To the right, and further. Missing when there is nothing to dismiss. */
  onDismiss?: () => void;
  children: React.ReactNode;
}

const LATER_AT = 80;
const LATER_MOST = 112;

/** A pull under way. */
interface Pull {
  /** How far the finger went, to the right. */
  x: number;
  /** Whether letting go now does it. */
  ready: boolean;
}

/**
 * A card in the list, with something to do on either side. What is under it is only rendered while it
 * is pulled, so at rest it keeps its exact edges.
 */
export function SwipeCard({ onLater, onDismiss, children }: SwipeCardProps) {
  const root = useRef<HTMLDivElement>(null);
  const [pull, setPull] = useState<Pull | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const held = useRef<(Pull & { since: number; middle: number }) | null>(null);
  const swipedAt = useRef(-Infinity);

  function rest() {
    if (held.current) swipedAt.current = performance.now();
    start.current = held.current = null;
    setPull(null);
  }

  const onTouchStart = (e: React.TouchEvent) => {
    if (held.current) rest();
    swipedAt.current = -Infinity;
    start.current = mayPull(e) ? { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY } : null;
  };

  const onTouchMove = (e: React.TouchEvent) => {
    if (!start.current) return;
    if (e.touches.length !== 1) return rest();
    const dx = e.touches[0]!.clientX - start.current.x;
    const dy = e.touches[0]!.clientY - start.current.y;
    if (!held.current) {
      const way = pullOf(dx, dy);
      if (!way) return;
      if (way === "other" || !(dx > 0 ? onDismiss : onLater)) return void (start.current = null);
      const box = root.current!.getBoundingClientRect();
      held.current = { x: 0, ready: false, since: performance.now(), middle: middleInSight(box) };
    }
    const x = Math.max(onLater ? -Infinity : 0, Math.min(onDismiss ? Infinity : 0, dx));
    const ready = x > 0 ? dismisses(x, dy, root.current!.offsetWidth) : -x >= LATER_AT;
    if (ready && !held.current.ready) haptic("medium");
    Object.assign(held.current, { x, ready });
    setPull({ x, ready });
  };

  const onTouchEnd = () => {
    const now = held.current;
    rest();
    if (!now) return;
    if (now.x > 0) {
      if (!now.ready) return;
      // For BoardMotion, which has it go on to that side
      const el = root.current!;
      el.dataset.flung = "";
      onDismiss?.();
      requestAnimationFrame(() => delete el.dataset.flung);
    } else if (now.ready || (now.x <= -32 && -now.x / Math.max(1, performance.now() - now.since) > 0.11)) {
      onLater?.();
    }
  };

  const x = pull?.x ?? 0;
  // Follows less once it will do it
  const shift = x < -LATER_AT ? Math.max(-LATER_MOST, -LATER_AT + (x + LATER_AT) * 0.35) : x;
  return (
    <div
      ref={root}
      className={cn("relative touch-pan-y", x !== 0 && "overflow-hidden sm:rounded-lg")}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={rest}
      onClickCapture={(e) => {
        // The end of a swipe is not a tap on where it ended
        if (e.timeStamp - swipedAt.current > 400) return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {x > 0 && (
        <PullLabel data-ready={pull?.ready ? "" : undefined} style={{ top: held.current?.middle }}>
          Dismiss
        </PullLabel>
      )}
      {x < 0 && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-muted text-[13px] font-medium text-foreground select-none sm:rounded-lg">
          <span
            style={{ top: held.current?.middle }}
            className={cn(
              "absolute right-4 inline-flex -translate-y-1/2 items-center gap-1.5 transition-[scale,opacity] duration-(--duration-state) ease-(--easing-state)",
              pull?.ready ? "scale-105 opacity-100" : "scale-95 opacity-75"
            )}
          >
            <Clock className="size-4" />
            Later
          </span>
        </div>
      )}
      <div
        className={cn("relative", !pull && "transition-transform duration-[220ms] ease-(--easing-enter) motion-reduce:transition-none")}
        style={shift ? { transform: `translate3d(${shift}px, 0, 0)` } : undefined}
      >
        {children}
      </div>
    </div>
  );
}
