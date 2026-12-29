import React, { useState } from "react";
import { cn } from "cn";
import type { AlwaysRule } from "../../shared/always";
import { errorText, setAlwaysYes } from "../api";
import { say } from "../notices";
import { alwaysLabel } from "../utils";
import { SettingGroup, settingLine, settingNote } from "./SettingRow";
import { Button } from "./ui/button";

/** What Board says yes to without asking, and the way to stop it. */
export function AlwaysYes({ rules, onRefresh }: { rules: AlwaysRule[]; onRefresh: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);

  async function turnOff(rule: AlwaysRule) {
    const label = alwaysLabel(rule.kind, rule.repo);
    setBusy(label);
    try {
      await setAlwaysYes(rule.repo, rule.kind, false);
      say(`Asking you again about ${label}`);
      onRefresh();
    } catch (err) {
      say(`Still on. ${errorText(err)}`, true);
    } finally {
      setBusy(null);
    }
  }

  if (rules.length === 0) {
    return (
      <p className={cn(settingNote, "mt-5")}>
        Board asks you every time. When an agent asks to merge or push, the question's … menu can make it always yes for
        that project.
      </p>
    );
  }

  return (
    <SettingGroup title="Always yes">
      <p className={cn(settingNote, "mt-0.5 mb-1")}>Board answers these for you and lists each one in the feed.</p>
      <ul>
        {rules.map((rule) => {
          const label = alwaysLabel(rule.kind, rule.repo);
          return (
            <li key={label} className={cn(settingLine, "flex min-h-12 items-center justify-between gap-4 py-2")}>
              <span className="min-w-0 truncate text-[15px] font-medium text-foreground first-letter:uppercase">{label}</span>
              <Button
                variant="outline"
                size="sm"
                className="shrink-0"
                aria-label={`Turn off always yes to ${label}`}
                disabled={busy === label}
                onClick={() => void turnOff(rule)}
              >
                Turn off
              </Button>
            </li>
          );
        })}
      </ul>
    </SettingGroup>
  );
}
