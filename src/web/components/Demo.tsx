import React, { useEffect } from "react";
import { cn } from "cn";
import { inApp, tellApp } from "../native";
import { say } from "../notices";
import { SettingGroup, settingNote, SettingRow } from "./SettingRow";
import { Button } from "./ui/button";

/** What a board of made-up agents that anybody can try says about itself. */

const GET_BOARD = "https://board.systems";
/** Leads out of the demo, unlike what its agents link to. */
const real = { "data-real": "", href: GET_BOARD, target: "_blank", rel: "noreferrer" };
/** A link in a line of small text, with room to tap it. */
export const linkClass =
  "relative cursor-pointer rounded-sm text-foreground underline decoration-foreground/30 underline-offset-3 transition-colors outline-none hover:decoration-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-1 pointer-coarse:after:-inset-y-3";

/** On top of the board. In the app it leads to where you type in your own address, which says where to get one. */
export function DemoLine() {
  return (
    <p data-demo="" className="mb-3 text-[13px] leading-5 text-muted-foreground select-none">
      A demo with made-up agents.{" "}
      {inApp() ? (
        <button type="button" className={linkClass} onClick={() => tellApp("change-board")}>
          Use your own
        </button>
      ) : (
        <a {...real} className={linkClass}>
          Get your own
        </a>
      )}
    </p>
  );
}

/** On top of Settings. */
export function AboutDemo() {
  return (
    <SettingGroup title="This is a demo">
      <SettingRow
        title={inApp() ? "Use your own Board" : "Get your own Board"}
        hint="The agents here are made up. Nobody else sees what you do, and it is gone within an hour."
        control={
          inApp() ? (
            <Button variant="outline" size="sm" onClick={() => tellApp("change-board")}>
              Change
            </Button>
          ) : (
            <Button variant="outline" size="sm" render={<a {...real} />}>
              See how
            </Button>
          )
        }
      />
    </SettingGroup>
  );
}

/** In the place of a setting that a demo has no use for: what it is for on a real board. */
export const DemoNote = ({ children }: { children: React.ReactNode }) => <p className={cn(settingNote, "mt-5")}>{children}</p>;

/** What the made-up agents link to doesn't exist, or is somebody else's. */
export function useMadeUpLinks(isDemo: boolean): void {
  useEffect(() => {
    if (!isDemo) return;
    const onClick = (ev: MouseEvent) => {
      const link = ev.target instanceof Element ? ev.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link || link.origin === location.origin || "real" in link.dataset) return;
      ev.preventDefault();
      ev.stopPropagation();
      say("That link is made up, like the rest of the demo.");
    };
    // Before anything else hears of it
    const events = ["click", "auxclick"] as const;
    for (const event of events) document.addEventListener(event, onClick, true);
    return () => {
      for (const event of events) document.removeEventListener(event, onClick, true);
    };
  }, [isDemo]);
}
