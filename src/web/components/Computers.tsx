import React, { useState } from "react";
import { cn } from "cn";
import type { BoardSettings, BoardState, T3NodeSummary } from "../../shared/types";
import { errorText, removeSignIn, startSignIn } from "../api";
import { haptic } from "../haptics";
import { inApp } from "../native";
import { say } from "../notices";
import type { SettingsPageId } from "../pages";
import { ago } from "../utils";
import { CodeSnippet } from "./CodeSnippet";
import { OnlyHere } from "./OnlyHere";
import { SettingGroup, SettingLink, settingLine, settingNote } from "./SettingRow";
import { Button } from "./ui/button";

/** Whether Board may tell busy agents there something right away, or some of them. */
export const isAllowed = ({ signIn }: T3NodeSummary): boolean => signIn?.state === "on" || signIn?.state === "partly";
/** Whether it could, until T3 stopped taking it. */
export const ranOut = ({ signIn }: T3NodeSummary): boolean => signIn?.state === "ended";

const day = (iso: string) => new Date(iso).toLocaleDateString([], { month: "long", day: "numeric" });

type WhenBusy = BoardSettings["whenBusy"] | undefined;

/** Whether busy agents there can be told something right away, for where that is something you can change. */
function accessText({ signIn }: T3NodeSummary, whenBusy: WhenBusy): string | null {
  if (!signIn) return null;
  const { state, until } = signIn;
  if (state === "on") {
    const what = whenBusy === "now" ? "Busy agents are told right away" : "Allowed";
    return until ? `${what} until ${day(until)}.` : `${what}.`;
  }
  if (state === "partly") return "Not Full access, so some answers still wait.";
  if (state === "ended") {
    const why = until && Date.parse(until) <= Date.now() ? `Ran out on ${day(until)}` : "Turned off in T3";
    return `${why}, so answers wait again.`;
  }
  // There is nothing to allow while everything waits
  return whenBusy === "now" ? "Answers wait until you allow it." : null;
}

interface ComputersProps extends Pick<BoardState, "nodes"> {
  whenBusy: WhenBusy;
  /** Where a new one joins, or null from another network, where it needs a key first. Undefined where none can. */
  joinUrl: string | null | undefined;
  /** No other computer can open that address. */
  onlyHere?: boolean;
  onRefresh: () => Promise<unknown>;
  onOpen: (id: SettingsPageId) => void;
}

/** Every computer once: how it is, and whether busy agents there can be told something right away. */
export function Computers({ nodes, whenBusy, joinUrl, onlyHere, onRefresh, onOpen }: ComputersProps) {
  const sorted = nodes.toSorted((a, b) => Number(b.online) - Number(a.online) || a.host.localeCompare(b.host));
  const explains = nodes.some((n) => accessText(n, whenBusy));
  const noneAllowed = !nodes.some(isAllowed);
  return (
    <>
      {sorted.length > 0 && (
        <SettingGroup>
          <ul>
            {sorted.map((n) => (
              <Computer key={n.host} node={n} whenBusy={whenBusy} first={noneAllowed} onRefresh={onRefresh} />
            ))}
          </ul>
          {explains && (
            <p className={cn(settingNote, "mt-2")}>
              Allowing a computer lets Board do anything in T3 there that you can. Board only uses it for what you write.
              T3 asks you how much to allow. Pick Full access.
            </p>
          )}
        </SettingGroup>
      )}
      {joinUrl !== undefined && (
        <SettingGroup title="Add a computer">
          {joinUrl && onlyHere ? (
            <>
              <p className={cn(settingNote, "py-2")}>
                <OnlyHere orElse="or open it to your own network:" />
              </p>
              <SettingLink to="networks" value="Closed" onOpen={onOpen} />
            </>
          ) : joinUrl ? (
            <div className="pt-2">
              <p className={cn(settingNote, "mb-3")}>
                Its T3 threads then show here, and you can answer them. It needs Tailscale and Board installed.
              </p>
              <CodeSnippet title="Run this on that computer" code={`board join ${joinUrl}`} />
            </div>
          ) : (
            <SettingLink to="networks" hint="It needs a key, which you make there." onOpen={onOpen} />
          )}
        </SettingGroup>
      )}
    </>
  );
}

interface ComputerProps {
  node: T3NodeSummary;
  whenBusy: WhenBusy;
  /** Nothing is allowed yet, so doing that is what there is to do here. */
  first: boolean;
  onRefresh: () => Promise<unknown>;
}

function Computer({ node, whenBusy, first, onRefresh }: ComputerProps) {
  const [removing, setRemoving] = useState(false);
  const [opening, setOpening] = useState(false);
  const { host, online, activeThreadCount: running, syncedAt, signIn } = node;
  const access = accessText(node, whenBusy);

  // The app opens the link itself. A browser may have to ask on the phone first
  async function allow(event: React.MouseEvent) {
    if (inApp()) return;
    event.preventDefault();
    if (opening) return;
    setOpening(true);
    try {
      location.assign(await startSignIn(host));
    } catch (err) {
      say(`Not allowed yet. ${errorText(err)}`, true);
    } finally {
      setOpening(false);
    }
  }

  async function remove() {
    haptic("light");
    setRemoving(true);
    try {
      await removeSignIn(host);
      await onRefresh();
    } catch (err) {
      say(`Still allowed. ${errorText(err)}`, true);
    } finally {
      setRemoving(false);
    }
  }

  return (
    <li className={cn(settingLine, "flex min-h-14 items-center justify-between gap-4 py-2.5")}>
      <div className="min-w-0">
        <p className={cn("truncate text-[15px] leading-5 font-medium", online ? "text-foreground" : "text-muted-foreground")}>{host}</p>
        <p className={cn(settingNote, "mt-0.5 tabular-nums")}>
          {online ? (running > 0 ? `${running} running` : "Online") : `Asleep, seen ${ago(syncedAt)}`}
        </p>
        {access && (
          <p role="status" className={cn(settingNote, "mt-0.5", whenBusy === "now" && ranOut(node) && "text-warning")}>
            {access}
          </p>
        )}
      </div>
      {access && (
        <div className="flex shrink-0 flex-col items-end gap-3.5 sm:flex-row sm:gap-2">
          {isAllowed(node) && (
            <Button variant="outline" size="sm" disabled={removing} onClick={() => void remove()} aria-label={`Stop allowing ${host}`}>
              Stop allowing
            </Button>
          )}
          {signIn?.state !== "on" && (
            <Button
              variant={whenBusy === "now" && (first || ranOut(node)) ? "default" : "outline"}
              size="sm"
              aria-label={`Allow ${host}`}
              render={<a href={`/api/t3/signin?host=${encodeURIComponent(host)}`} target="_blank" rel="noreferrer" onClick={(e) => void allow(e)} />}
            >
              {signIn?.state === "off" ? "Allow" : "Allow again"}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}
