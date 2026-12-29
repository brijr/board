import React, { useEffect, useRef, useState } from "react";
import type { QuietHours as Hours } from "../../shared/types";
import { SettingGroup, SettingRow, SettingSwitch } from "./SettingRow";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const zoneHere = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const city = (zone: string) => zone.split("/").at(-1)!.replaceAll("_", " ");
const clockIn = (timeZone: string) => new Date().toLocaleString("en", { timeZone });

/** Without another change for this long, you are done with it. */
const DONE_MS = 1500;

interface TimeProps {
  label: string;
  value: string;
  /** The other end, which it passes on the way but can't stay at. */
  other: string;
  onChange: (time: string) => void;
}

/** Takes the time once you are done with it, not every one the wheel passes. */
function Time({ label, value, other, onChange }: TimeProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const keep = useRef(() => {});
  keep.current = () => {
    setDraft(null);
    if (draft && draft !== value) onChange(draft);
  };
  // Not every phone leaves the field when its picker closes
  useEffect(() => {
    if (!draft || draft === other) return;
    const timer = setTimeout(() => keep.current(), DONE_MS);
    return () => clearTimeout(timer);
  }, [draft, other]);
  useEffect(() => () => keep.current(), []);
  return (
    <Input
      type="time"
      aria-label={label}
      className="w-auto tabular-nums"
      value={draft ?? value}
      onChange={(e) => setDraft(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
      onBlur={() => keep.current()}
    />
  );
}

interface QuietHoursProps {
  hours: Hours;
  onChange: (hours: Hours) => void;
}

/** Kept by the board, so unlike what else is about notifications it goes for every device. */
export function QuietHours({ hours, onChange }: QuietHoursProps) {
  const { on, from, to, zone } = hours;
  const here = zoneHere();
  const change = (pick: Partial<Hours>) => onChange({ ...hours, zone: here, ...pick });
  return (
    <SettingGroup title="On every device">
      <SettingSwitch
        title="Quiet hours"
        hint={
          on
            ? "Only what is urgent reaches you. The rest comes in one notification when they end."
            : "Let questions wait until the morning."
        }
        checked={on}
        onChange={(on) => change({ on })}
      />
      {on && (
        <>
          <SettingRow title="From" control={<Time label="Quiet hours from" value={from} other={to} onChange={(from) => change({ from })} />} />
          <SettingRow title="To" control={<Time label="Quiet hours to" value={to} other={from} onChange={(to) => change({ to })} />} />
          {zone && clockIn(zone) !== clockIn(here) && (
            <SettingRow
              title="Time zone"
              hint={`They go by the time in ${city(zone)}.`}
              control={
                <Button variant="outline" size="sm" onClick={() => change({})}>
                  Use {city(here)}
                </Button>
              }
            />
          )}
        </>
      )}
    </SettingGroup>
  );
}
