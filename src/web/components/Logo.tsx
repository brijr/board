import React from "react";
import { cn } from "cn";
import { asLine, drawing, type Light } from "../../shared/mark";

const WORDS: Record<Light, string> = {
  connected: "Connected",
  "needs-you": "Something needs you",
  "no-connection": "No connection",
};

const COLOR: Record<Light, string> = {
  connected: "var(--logo-connected)",
  "needs-you": "var(--logo-needs-you)",
  "no-connection": "var(--muted-foreground)",
};

/**
 * The first logo was ボ, as in ボード, which still stands behind the name. This one is three dots, one on
 * top of two. The one at the lower right is the light: green with a connection, open and amber while
 * something needs you, small and grey without a connection.
 */
export function Logo({ light, className }: { light: Light; className?: string }) {
  const { dots, light: l } = drawing(20, light);
  const line = asLine(l);
  return (
    <svg viewBox="0 0 20 20" width={20} height={20} role="img" aria-label={WORDS[light]} data-light={light} className={cn("size-5 shrink-0", className)}>
      {dots.map((dot) => (
        <circle key={`${dot.x} ${dot.y}`} cx={dot.x} cy={dot.y} r={dot.r} fill="currentColor" />
      ))}
      <circle
        cx={l.x}
        cy={l.y}
        fill="none"
        className="transition-[r,stroke,stroke-width] duration-250 motion-reduce:transition-none"
        style={{ r: line.r, stroke: COLOR[light], strokeWidth: line.width }}
      />
    </svg>
  );
}
