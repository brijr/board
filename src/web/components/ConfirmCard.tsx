import React, { useEffect, useLayoutEffect, useRef } from "react";
import type { Confirm } from "../cards";
import type { Said } from "../confirms";
import { choiceClass } from "./AnswerBox";
import { PostHeader, avatarColumn, postGrid, postText } from "./Post";
import { Tap } from "./Tap";
import { AgentAvatar } from "./Thread";
import { Button } from "./ui/button";

/** A tap this soon was meant for what was there before. */
const TOO_SOON_MS = 500;

interface ConfirmCardProps {
  ask: Confirm["ask"];
  /** False while it is under another card. */
  up: boolean;
  onAnswer: (e: React.MouseEvent, what: Said) => void;
  /** Whether you can see it. */
  onSight: (inSight: boolean) => void;
}

/**
 * Asks whether a browser is yours, or whether to allow what one of them wants to change. Nothing is recommended, and no
 * key answers it, since an agent can be the one who asks.
 */
export function ConfirmCard({ ask, up, onAnswer, onSight }: ConfirmCardProps) {
  const root = useRef<HTMLDivElement>(null);
  const upAt = useRef(performance.now());
  useLayoutEffect(() => void (upAt.current = performance.now()), [up]);
  const sight = useRef(onSight);
  sight.current = onSight;
  useEffect(() => {
    if (!up) return;
    const observer = new IntersectionObserver((seen) => sight.current(seen.at(-1)!.isIntersecting), { threshold: 0.5 });
    observer.observe(root.current!);
    return () => {
      observer.disconnect();
      sight.current(false);
    };
  }, [up]);

  const answer = (what: Said) => (e: React.MouseEvent) => performance.now() - upAt.current > TOO_SOON_MS && onAnswer(e, what);
  const choice = (label: string, what: Said) => (
    <Button variant="outline" size="lg" className={choiceClass} onClick={answer(what)}>
      {label}
      <Tap inset="-3px -1px" />
    </Button>
  );

  return (
    <div ref={root} className={postGrid}>
      <div className={avatarColumn}>
        <AgentAvatar agent="Board" />
      </div>
      <div className="flex min-w-0 flex-col gap-2.5">
        <div className={postText}>
          <PostHeader name="Board" status={{ label: "Needs you", tone: "warn" }} />
          <p className="font-semibold">{"numbers" in ask ? "Is this you?" : "Allow this?"}</p>
          {"numbers" in ask ? (
            <p className="wrap-anywhere">{ask.from} wants to count as you. If you started that, tap the number it shows.</p>
          ) : (
            <>
              <p className="wrap-anywhere">{ask.what}</p>
              <p className="mt-1 text-[13px] leading-5 wrap-anywhere text-muted-foreground">
                Asked for in {ask.from}. If that wasn’t you, tap No.
              </p>
            </>
          )}
        </div>
        <div className="flex max-w-md flex-col gap-1.5">
          {"numbers" in ask ? (
            <>
              <div className="grid grid-cols-3 gap-1.5">
                {ask.numbers.map((number) => (
                  <Button
                    key={number}
                    variant="outline"
                    className="h-14 rounded-xl text-xl font-semibold tabular-nums"
                    onClick={answer(number)}
                  >
                    {number}
                    <Tap inset="-3px -1px" />
                  </Button>
                ))}
              </div>
              {choice("None of these", null)}
            </>
          ) : (
            <>
              {choice("Allow", true)}
              {choice("No", false)}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
