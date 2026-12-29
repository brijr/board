import React, { useState } from "react";
import { Check } from "lucide-react";
import { cn } from "cn";
import { DONE, STILL_NEEDED, YOU_DO_IT } from "../../shared/tasks";
import { haptic } from "../haptics";
import { Tap } from "./Tap";
import { Button } from "./ui/button";
import { Kbd } from "./ui/kbd";

/** Ticks these too, or takes them all away when they are ticked already. */
export function tick(ticked: string[], choices: string[]): string[] {
  const others = ticked.filter((c) => !choices.includes(c));
  return others.length + choices.length === ticked.length ? others : [...others, ...choices];
}

/** Choices ticked on questions that take several, by question. */
export function usePicked() {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const toggle = (id: string, choices: string[]) => {
    haptic("light");
    setPicked((p) => ({ ...p, [id]: tick(p[id] ?? [], choices) }));
  };
  return [picked, toggle] as const;
}

/** One answer to tap, on a line of its own. */
export const choiceClass =
  "h-auto min-h-10 w-full justify-start rounded-xl py-2 text-left text-[15px] leading-5 font-semibold whitespace-normal max-sm:min-h-11";

interface AnswerBoxProps {
  choices: string[];
  recommended?: string | null;
  /** Takes several, sent together. */
  multi?: boolean;
  chosen?: string[];
  onToggle: (choices: string[]) => void;
  onAnswer: (e: React.MouseEvent, answer: string) => void;
  /** A few quiet words under it all. */
  note?: string | null;
  /** The box for writing an answer. */
  children?: React.ReactNode;
}

/** How a question is answered: a tap on a choice, several of them, or words of your own. */
export function AnswerBox({
  choices,
  recommended,
  multi = false,
  chosen = [],
  onToggle,
  onAnswer,
  note,
  children,
}: AnswerBoxProps) {
  // In the order they were offered, whatever order they were ticked in
  const multiAnswer = choices.filter((c) => chosen.includes(c)).join(", ");
  const pickedAll = choices.every((c) => chosen.includes(c));

  return (
    <div className="flex flex-col gap-3">
      {choices.length > 0 && (
        <div
          role={multi ? "group" : undefined}
          aria-label={multi ? "Pick any that apply" : undefined}
          className="flex max-w-md flex-col gap-1.5"
        >
          {choices.map((c, i) => (
            <Button
              key={c}
              variant={!multi && c === recommended ? "default" : "outline"}
              size="lg"
              data-choice=""
              aria-pressed={multi ? chosen.includes(c) : undefined}
              className={cn(
                choiceClass,
                multi &&
                  chosen.includes(c) &&
                  "border-foreground bg-foreground/[0.06] dark:border-foreground dark:bg-foreground/10"
              )}
              onClick={(e) => (multi ? onToggle([c]) : onAnswer(e, c))}
            >
              {multi && (
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-[4px] border",
                    chosen.includes(c)
                      ? "border-foreground bg-foreground text-background"
                      : "border-foreground/30"
                  )}
                >
                  {chosen.includes(c) && <Check className="size-3" strokeWidth={3} />}
                </span>
              )}
              {i < 9 && (
                <Kbd
                  aria-hidden="true"
                  className={cn(
                    "pointer-coarse:hidden",
                    !multi && "-ml-1.5",
                    !multi && c === recommended && "bg-background/20 text-background"
                  )}
                >
                  {i + 1}
                </Kbd>
              )}
              <span className="min-w-0 wrap-anywhere">
                {c}{" "}
                {c === recommended && (
                  // The solid button says it for a single answer
                  <span
                    className={
                      multi ? "ml-1 text-[13px] font-normal whitespace-nowrap text-muted-foreground" : "sr-only"
                    }
                  >
                    Recommended
                  </span>
                )}
              </span>
              <Tap inset="-3px -1px" />
            </Button>
          ))}
        </div>
      )}

      {multi && (
        <div className="flex items-center gap-1.5">
          <Button
            size="lg"
            data-send=""
            className="max-sm:flex-1 sm:min-w-28"
            disabled={chosen.length === 0}
            onClick={(e) => onAnswer(e, multiAnswer)}
          >
            {chosen.length > 0 ? `Send ${chosen.length}` : "Send"}
            <Kbd aria-hidden="true" className="-mr-1 pointer-coarse:hidden">
              ↵
            </Kbd>
            <Tap inset="-3px -1px" />
          </Button>
          {/* As wide with either */}
          <Button variant="ghost" size="lg" className="min-w-25" onClick={() => onToggle(choices)}>
            {pickedAll ? "Pick none" : "Pick all"}
            <Tap inset="-3px -1px" />
          </Button>
        </div>
      )}

      {children}
      {note && <p className="text-[13px] leading-5 text-muted-foreground text-pretty">{note}</p>}
    </div>
  );
}

interface TaskAnswersProps {
  /** When you asked whether it is still needed, until its agent writes back. */
  asked: string | null;
  onAnswer: (e: React.MouseEvent, answer: typeof DONE | typeof YOU_DO_IT) => void;
  onAsk: () => void;
}

/** One tap for a task that came without choices, on a single row. */
export function TaskAnswers({ asked, onAnswer, onAsk }: TaskAnswersProps) {
  const button = (label: string, key: number, props: Partial<React.ComponentProps<typeof Button>>) => (
    <Button
      variant="outline"
      size="lg"
      data-choice=""
      className="min-w-0 rounded-xl px-1 text-[15px] font-semibold max-sm:min-h-11"
      {...props}
    >
      <Kbd aria-hidden="true" className="max-sm:hidden pointer-coarse:hidden">
        {key}
      </Kbd>
      <span className="truncate">{label}</span>
      <Tap inset="-3px -1px" />
    </Button>
  );
  return (
    // Each keeps its width whatever it says
    <div className="grid max-w-md grid-cols-[4fr_5fr_7fr] gap-1.5">
      {button(DONE, 1, { onClick: (e) => onAnswer(e, DONE) })}
      {button(YOU_DO_IT, 2, { onClick: (e) => onAnswer(e, YOU_DO_IT) })}
      {button(asked ? `Asked ${asked}` : STILL_NEEDED, 3, { disabled: asked !== null, onClick: onAsk })}
    </div>
  );
}
