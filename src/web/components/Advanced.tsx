import React from "react";
import { cn } from "cn";
import type { AccessState } from "../../shared/access";
import type { AgentHookSummary } from "../../shared/types";
import type { AppOffer } from "../iphone";
import type { SettingsPageId } from "../pages";
import { CodeSnippet } from "./CodeSnippet";
import { IphoneApp } from "./IphoneApp";
import { LinkPreviewsSetting } from "./LinkPreviewsSetting";
import { SettingGroup, SettingLink, SettingRow, settingNote } from "./SettingRow";

interface AdvancedProps {
  hooks: AgentHookSummary[];
  /** Null on a board that doesn't say. */
  access: AccessState | null;
  /** Whether an agent can be set up from here without a key. */
  byHand: boolean;
  /** Undefined with a board that can't do it yet. */
  linkPreviews: boolean | undefined;
  onLinkPreviews: (on: boolean) => void;
  /** Its previews are made up. */
  demo?: boolean;
  /** Null where there is none to get. */
  app: AppOffer | null;
  boardUrl: string;
  version: string;
  onOpen: (id: SettingsPageId) => void;
}

/** What most people never need, and nobody needs often. */
export function Advanced({ hooks, access, byHand, linkPreviews, onLinkPreviews, demo, app, boardUrl, version, onOpen }: AdvancedProps) {
  const failed = hooks.filter((h) => h.lastError).length;
  return (
    <SettingGroup>
      <SettingLink
        to="hooks"
        value={hooks.length > 0 ? String(hooks.length) : "None"}
        hint={failed > 0 && `${failed === 1 ? "One" : failed} didn't get through last time.`}
        needsYou
        onOpen={onOpen}
      />
      {byHand && <SettingLink to="manual" onOpen={onOpen} />}
      {access && <SettingLink to="networks" value={access.addresses.length > 0 ? "Open" : "Closed"} onOpen={onOpen} />}
      <LinkPreviewsSetting on={linkPreviews} onChange={onLinkPreviews} demo={demo} />
      {app && <IphoneApp offer={app} boardUrl={boardUrl} />}
      <SettingRow title="Version" control={<span className="text-[15px] text-muted-foreground tabular-nums">{version}</span>} />
    </SettingGroup>
  );
}

/** The lines that set an agent up without Board doing it. */
export function ByHand({ prompt, boardUrl }: { prompt: string; boardUrl: string }) {
  return (
    <div className="mt-5 flex flex-col gap-5">
      <div>
        <CodeSnippet title="The line for any agent" code={prompt} />
        <p className={cn(settingNote, "mt-1.5")}>
          Paste it into an agent, or into your global CLAUDE.md or AGENTS.md so that every new session has it.
        </p>
      </div>
      <CodeSnippet title="MCP URL" code={`${boardUrl}/mcp`} />
      <CodeSnippet title="Claude Code" code={`claude mcp add --transport http board ${boardUrl}/mcp`} />
      <CodeSnippet title="Wake a terminal agent" code={`board watch --for ops-agent --exec 'your-handler'`} />
    </div>
  );
}
