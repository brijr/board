import React, { useCallback, useEffect, useState } from "react";
import type { MyAsk } from "../../shared/devices";
import { errorText, post } from "../api";
import { doneConfirming, readDevices, useConfirming, useOnPhone } from "../device";
import { say } from "../notices";
import { useCover } from "../tabs";
import { CodeSnippet } from "./CodeSnippet";
import { settingNote } from "./SettingRow";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";

const LOOK_AGAIN_MS = 2000;

/**
 * Says what to do on another device, once something here needs that: tap the number that says this browser is the
 * human's, or allow what they are changing.
 */
export function ConfirmBrowser({ stamp }: { stamp: string | undefined }) {
  const confirming = useConfirming();
  const onPhone = useOnPhone();
  const open = confirming || onPhone !== null;
  useCover(open);
  return (
    <Dialog open={open} onOpenChange={(next) => next || (confirming ? doneConfirming(false) : onPhone?.stop())}>
      <DialogContent className="text-left sm:max-w-sm" initialFocus="content">
        {confirming ? (
          <Asking stamp={stamp} />
        ) : (
          onPhone && (
            <>
              <DialogHeader className="px-0 text-left">
                <DialogTitle>Allow this on {onPhone.ask.on}</DialogTitle>
                <DialogDescription className="wrap-anywhere text-pretty">
                  {onPhone.ask.what}. {onPhone.ask.unopened ? "Open Board there first. It" : "It"} goes on here once you do.
                </DialogDescription>
              </DialogHeader>
              {onPhone.ask.unopened && (
                <p className={settingNote}>
                  Don’t use it any more? Run{" "}
                  <code className="font-mono text-xs text-foreground">board access remove {onPhone.ask.on}</code> on the computer
                  Board runs on.
                </p>
              )}
            </>
          )
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Why it is over without a yes. Somebody who missed the number isn't told that they said no. */
const WHY: Partial<Record<MyAsk["state"] | "gone", string>> = {
  no: "On your other device, another number or “None of these” was tapped.",
  over: "Nobody tapped the number in time.",
  stopped: "It was closed in another window of this browser.",
  gone: "Board was started again in the meantime, so this has to start again too.",
};

/** How it stands: nothing back yet, waiting for the human, or why it won't happen like this. */
type Step = { ask: MyAsk; on: string } | { failed: string; again: boolean } | null;

function Asking({ stamp }: { stamp: string | undefined }) {
  const [step, setStep] = useState<Step>(null);
  const [attempt, setAttempt] = useState(0);
  const waits = step !== null && "ask" in step;

  useEffect(() => {
    let gone = false;
    const start = async () => {
      const before = await readDevices();
      if (gone) return;
      if (before?.you) return done();
      try {
        const res = await post("/api/devices/ask", {}, "Couldn't ask");
        const { mine } = (await res.json()) as { mine?: MyAsk };
        if (gone) return;
        // On a new board there is nobody to ask, and the first browser counts at once
        if (!mine) return done();
        setStep({ ask: mine, on: before?.confirmOn ?? "another device" });
      } catch (err) {
        if (!gone) setStep({ failed: errorText(err), again: before?.confirmOn !== null });
      }
    };
    setStep(null);
    void start();
    return () => {
      gone = true;
    };
  }, [attempt]);

  // Closed before the other device said anything
  useEffect(() => {
    if (!waits) return;
    return () => void post("/api/devices/cancel", {}, "").catch(() => {});
  }, [waits]);

  const look = useCallback(async () => {
    const now = await readDevices();
    if (now?.you) return done();
    if (!now || now.mine?.state === "open") return;
    setStep({ failed: WHY[now.mine?.state ?? "gone"] ?? WHY.gone!, again: true });
  }, []);
  useEffect(() => {
    if (!waits) return;
    void look();
    const timer = setInterval(() => void look(), LOOK_AGAIN_MS);
    return () => clearInterval(timer);
  }, [waits, look, stamp]);

  if (step && "failed" in step) {
    return (
      <>
        <DialogHeader className="px-0 text-left">
          <DialogTitle>Not confirmed</DialogTitle>
          <DialogDescription className="text-pretty">{step.failed}</DialogDescription>
        </DialogHeader>
        {step.again ? (
          <>
            <Button size="lg" onClick={() => setAttempt(attempt + 1)}>
              Try again
            </Button>
            <OtherWay lead="Or run" />
          </>
        ) : (
          <WayIn />
        )}
      </>
    );
  }

  return (
    <>
      <DialogHeader className="px-0 text-left">
        <DialogTitle>Confirm this browser</DialogTitle>
        <DialogDescription className="text-pretty">
          Open Board on {step ? step.on : "your phone"} and tap this number there. You do this once for each browser.
        </DialogDescription>
      </DialogHeader>
      <p role="status" className="h-16 text-6xl leading-16 font-semibold tracking-tight text-foreground tabular-nums">
        {step?.ask.number}
      </p>
      <OtherWay />
    </>
  );
}

function OtherWay({ lead = "Not at hand? Run" }) {
  return (
    <p className={settingNote}>
      {lead} <code className="font-mono text-xs text-foreground">board access invite</code> on the computer Board runs
      on, and open its link here.
    </p>
  );
}

/** For when there is no such device. */
function WayIn() {
  return (
    <div className="flex flex-col gap-1.5">
      <CodeSnippet title="Run this on the computer Board runs on" code="board access invite" />
      <p className={settingNote}>Then open the link it gives you in this browser.</p>
    </div>
  );
}

function done() {
  doneConfirming(true);
  say("This browser counts as you now");
}
