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
 * Asks whether a browser is yours. Nothing is recommended, and no key answers it, since an agent can be the one who
 * asks.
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

  return (
    <div ref={root} className={postGrid}>
      <div className={avatarColumn}>
        <AgentAvatar agent="Board" />
      </div>
      <div className="flex min-w-0 flex-col gap-2.5">
        <div className={postText}>
          <PostHeader name="Board" status={{ label: "Needs you", tone: "warn" }} />
          <p className="font-semibold">Is this you?</p>
          <p className="wrap-anywhere">{ask.from} wants to count as you. If you started that, tap the number it shows.</p>
        </div>
        <div className="flex max-w-md flex-col gap-1.5">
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
          <Button variant="outline" size="lg" className={choiceClass} onClick={answer(null)}>
            None of these
            <Tap inset="-3px -1px" />
          </Button>
        </div>
      </div>
    </div>
  );
}
