import React, { useId, useState } from "react";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "cn";
import { haptic } from "../haptics";
import { SETTINGS_PAGES, type SettingsPageId } from "../pages";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible";
import { Switch } from "./ui/switch";

/** Between two things in a list. */
export const settingLine = "border-(length:--border-hairline) border-x-0 border-b-0 first:border-t-0";
const titleClass = "text-[15px] leading-5 font-medium text-foreground";
/** What says more about a setting, under it or on its own. */
export const settingNote = "text-[13px] leading-[18px] text-muted-foreground text-pretty wrap-anywhere";
const needsYouClass = "text-warning";

/** Settings that belong together, with a hairline between them. */
export function SettingGroup({ title, children }: { title?: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={title && id} className={cn("first-of-type:mt-5", title ? "mt-7" : "mt-5")}>
      {title && (
        <h2 id={id} className="text-[13px] font-medium text-muted-foreground">
          {title}
        </h2>
      )}
      <div>{children}</div>
    </section>
  );
}

interface SettingRowProps {
  title: string;
  hint?: React.ReactNode;
  /** The hint is about something only you can put right. */
  needsYou?: boolean;
  /** What you change it with, on the right. */
  control?: React.ReactNode;
  /** Under both. */
  children?: React.ReactNode;
  className?: string;
}

export function SettingRow({ title, hint, needsYou, control, children, className }: SettingRowProps) {
  return (
    <div className={cn(settingLine, "py-3", className)}>
      <div className="flex min-h-8 items-center justify-between gap-4">
        <div className="min-w-0">
          <p className={titleClass}>{title}</p>
          {hint && <p className={cn(settingNote, "mt-0.5", needsYou && needsYouClass)}>{hint}</p>}
        </div>
        {control && <div className="shrink-0">{control}</div>}
      </div>
      {children}
    </div>
  );
}

interface SettingLinkProps extends Pick<SettingRowProps, "hint" | "needsYou"> {
  /** The page it opens, which gives it its name. */
  to: SettingsPageId;
  /** Another name than that. */
  title?: string;
  /** How it is set now, so you often need not open it. */
  value?: string;
  onOpen: (id: SettingsPageId) => void;
}

/** Opens a page of its own. */
export function SettingLink({ to, title = SETTINGS_PAGES[to], value, hint, needsYou, onOpen }: SettingLinkProps) {
  return (
    <div className={settingLine}>
      <button
        type="button"
        data-opens={to}
        onClick={() => onOpen(to)}
        className="-mx-3 flex min-h-12 w-[calc(100%+1.5rem)] cursor-pointer items-start gap-2 px-3 py-3.5 text-left transition-colors duration-(--duration-state) outline-none hover:bg-(--row-hover) active:bg-(--row-hover) focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset sm:rounded-lg"
      >
        <span className="min-w-0 flex-1">
          {/* Under the name where there is no room beside it */}
          <span className="flex flex-wrap items-baseline justify-between gap-x-4">
            <span className={titleClass}>{title}</span>
            {value && <span className="text-[15px] leading-5 text-muted-foreground tabular-nums">{value}</span>}
          </span>
          {hint && <span className={cn(settingNote, "mt-0.5 block", needsYou && needsYouClass)}>{hint}</span>}
        </span>
        <ChevronRight aria-hidden="true" className="-mr-1 h-lh w-4 shrink-0 text-[15px] leading-5 text-muted-foreground/70" />
      </button>
    </div>
  );
}

interface SettingSwitchProps extends Omit<SettingRowProps, "control"> {
  checked: boolean;
  onChange: (on: boolean) => void;
}

/** A setting that is on or off. Tapping its words works too. */
export function SettingSwitch({ title, hint, needsYou, checked, onChange, children }: SettingSwitchProps) {
  const id = useId();
  return (
    <div className={cn(settingLine, "py-3")}>
      <div className="flex min-h-8 items-center justify-between gap-4">
        <label htmlFor={id} className="-my-3 min-w-0 flex-1 cursor-pointer py-3 select-none">
          <span className={cn(titleClass, "block")}>{title}</span>
          {hint && (
            <span id={`${id}-hint`} role="status" className={cn(settingNote, "mt-0.5 block", needsYou && needsYouClass)}>
              {hint}
            </span>
          )}
        </label>
        <Switch
          id={id}
          aria-describedby={hint ? `${id}-hint` : undefined}
          checked={checked}
          onCheckedChange={(on) => {
            haptic("light");
            onChange(on);
          }}
        />
      </div>
      {children}
    </div>
  );
}

interface SettingChoiceProps<T extends string> {
  title: string;
  options: Array<{ id: T; label: string; hint: string }>;
  value: T;
  onChange: (id: T) => void;
}

/** A setting with a few ways to go. Each says what it does, so you know before you pick it. */
export function SettingChoice<T extends string>({ title, options, value, onChange }: SettingChoiceProps<T>) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={title}>
      {options.map(({ id, label, hint }) => (
        <div key={id} className={settingLine}>
          <label className="relative flex min-h-14 cursor-pointer items-center justify-between gap-4 rounded-md py-3 select-none has-focus-visible:ring-3 has-focus-visible:ring-ring/50">
            <input
              type="radio"
              name={name}
              className="sr-only"
              checked={value === id}
              onChange={() => {
                haptic("light");
                onChange(id);
              }}
            />
            <span className="min-w-0">
              <span className={cn(titleClass, "block")}>{label}</span>
              <span className={cn(settingNote, "mt-0.5 block")}>{hint}</span>
            </span>
            <Check
              aria-hidden="true"
              strokeWidth={2.5}
              className={cn("size-5 shrink-0 transition-opacity duration-(--duration-state)", value !== id && "opacity-0")}
            />
          </label>
        </div>
      ))}
    </div>
  );
}

/** More about what is above it, folded away. */
export function SettingFold({ title, hint, children }: Pick<SettingRowProps, "title" | "hint" | "children">) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={settingLine}>
      <CollapsibleTrigger className="flex min-h-14 w-full cursor-pointer items-center justify-between gap-4 rounded-md py-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        <span className="min-w-0">
          <span className={cn(titleClass, "block")}>{title}</span>
          {hint && <span className={cn(settingNote, "mt-0.5 block")}>{hint}</span>}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform duration-(--duration-state) ease-(--easing-state)",
            open && "rotate-180"
          )}
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="p-px pb-4">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
