import { useEffect, useState } from "react";
import { announce } from "@ui-sdk/core";
import { cn } from "cn";
import { CheckIcon } from "lucide-react";
import type { AccessState } from "../../shared/access";
import { setupPrompt } from "../../shared/prompt";
import { addressOf, isOnlyHere, useAccess } from "../access";
import { copyToClipboard } from "../utils";
import { OnlyHere } from "./OnlyHere";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";

interface FirstScreenProps {
  boardUrl: string;
  /** Opens Settings, for when the line can't be copied here. */
  onConnect: () => void;
}

/** A board that nobody has used yet. */
export function FirstScreen(props: FirstScreenProps) {
  const { access } = useAccess();
  return <Ready {...props} access={access} />;
}

/** What to paste into an agent. None from another network, where the line has to have a key in it. */
export const lineToPaste = (boardUrl: string, access: AccessState | null): string | null =>
  access?.you ? null : setupPrompt(addressOf(boardUrl));

export function Ready({ boardUrl, access, onConnect }: FirstScreenProps & { access: AccessState | null }) {
  const here = isOnlyHere(addressOf(boardUrl));
  const line = lineToPaste(boardUrl, access);
  return (
    <Empty variant="outline">
      <EmptyHeader>
        <EmptyTitle>Board is ready</EmptyTitle>
        <EmptyDescription>
          Paste one line into any agent on {line === null ? "your network" : here ? "this computer" : "your computers"}. Its
          updates and questions then show up here.
        </EmptyDescription>
        {here && line !== null && !access?.addresses.length && (
          <EmptyDescription className="mt-2">
            <OnlyHere orElse="or see Settings, Advanced, Other networks." />
          </EmptyDescription>
        )}
      </EmptyHeader>
      {line !== null ? (
        <CopyLine line={line} onFail={onConnect} />
      ) : (
        <EmptyContent>
          <Button size="sm" onClick={onConnect}>
            Connect an agent
          </Button>
        </EmptyContent>
      )}
    </Empty>
  );
}

/** Copies the line that connects an agent, and then says what to do with it. */
function CopyLine({ line, onFail }: { line: string; onFail: () => void }) {
  // Counts, so pressing again restarts the wait
  const [copies, setCopies] = useState(0);
  const [justNow, setJustNow] = useState(false);
  useEffect(() => {
    if (copies === 0) return;
    setJustNow(true);
    const timer = setTimeout(() => setJustNow(false), 2000);
    return () => clearTimeout(timer);
  }, [copies]);

  async function copy() {
    if (!(await copyToClipboard(line))) return onFail();
    setCopies((n) => n + 1);
    announce("Copied. Now paste it into your agent.");
  }

  return (
    <EmptyContent>
      <Button size="sm" onClick={() => void copy()}>
        {/* One on the other, so the button stays as wide as it is */}
        <span className="grid place-items-center *:col-start-1 *:row-start-1 *:transition-opacity *:duration-(--duration-state)">
          <span className={cn(justNow && "opacity-0")}>Connect an agent</span>
          <span aria-hidden="true" className={cn("inline-flex items-center gap-1.5", !justNow && "opacity-0")}>
            <CheckIcon />
            Copied
          </span>
        </span>
      </Button>
      {copies > 0 && (
        <p className="w-full text-pretty text-muted-foreground">
          Now paste it into Claude Code, Codex, Cursor or any other agent.
        </p>
      )}
    </EmptyContent>
  );
}
