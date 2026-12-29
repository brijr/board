import { useEffect, useRef, useSyncExternalStore } from "react";
import { CircleCheck, House, Search, Settings, type LucideIcon } from "lucide-react";
import { cn } from "cn";
import { haptic } from "../haptics";
import { useIsPhone } from "../hooks";
import { appHasTabs, isCovered, onCovered, TAB_EVENT, TABS, tellTabs, type Tab } from "../tabs";
import { Tap } from "./Tap";

const ICONS: Record<Tab, LucideIcon> = { home: House, tasks: CircleCheck, search: Search, settings: Settings };

interface TabBarProps {
  current: Tab;
  /** Questions waiting on the feed, marked while you are somewhere else. */
  waiting: number;
  /** Tasks that agents added since you last looked at them. */
  tasks: number;
  onSelect: (tab: Tab) => void;
}

/** Along the bottom of a phone. Wider screens have the same in the header. */
export const TabBar = (props: TabBarProps) => (appHasTabs() ? <AppTabBar {...props} /> : <PageTabBar {...props} />);

/** Has the iPhone app draw them, and keeps their place on the page. */
function AppTabBar({ current, waiting, tasks, onSelect }: TabBarProps) {
  const phone = useIsPhone();
  const covered = useSyncExternalStore(onCovered, isCovered);
  const shown = phone && !covered;
  const select = useRef(onSelect);
  select.current = onSelect;

  useEffect(() => tellTabs({ current, waiting, tasks, shown }), [current, waiting, tasks, shown]);

  useEffect(() => {
    const onTab = (e: Event) => {
      haptic("light");
      select.current((e as CustomEvent<Tab>).detail);
    };
    window.addEventListener(TAB_EVENT, onTab);
    return () => {
      window.removeEventListener(TAB_EVENT, onTab);
      tellTabs({ current: "home", waiting: 0, tasks: 0, shown: false });
    };
  }, []);

  return (
    <div
      aria-hidden="true"
      className="board-tabs invisible fixed inset-x-0 bottom-0 h-[calc(var(--board-tab-bar)+env(safe-area-inset-bottom,0px))] sm:hidden"
    />
  );
}

function PageTabBar({ current, waiting, tasks, onSelect }: TabBarProps) {
  return (
    <nav
      aria-label="Board"
      className="board-tabs fixed inset-x-0 bottom-0 z-30 border-t border-border/70 bg-background/90 pb-[env(safe-area-inset-bottom,0px)] backdrop-blur-xl backdrop-saturate-180 select-none sm:hidden"
    >
      <div className="grid h-(--board-tab-bar) grid-cols-4">
        {TABS.map(({ id, label }) => {
          const Icon = ICONS[id];
          const active = id === current;
          const count = active ? 0 : id === "home" ? waiting : id === "tasks" ? tasks : 0;
          return (
            <button
              key={id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => {
                haptic("light");
                onSelect(id);
              }}
              className={cn(
                "relative flex items-center justify-center outline-none transition-[scale,color] duration-(--duration-state) ease-(--easing-state) active:scale-90 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset",
                active ? "text-foreground" : "text-foreground/35"
              )}
            >
              <span className="relative">
                <Icon
                  aria-hidden="true"
                  // The house fills in, door and all; the others have no inside to fill
                  className={cn("size-[26px]", active && id === "home" && "fill-current [&>path:first-child]:hidden")}
                  strokeWidth={active ? 2.75 : 2.25}
                />
                {count > 0 && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "absolute -top-0.5 -right-1 size-2 rounded-full ring-2 ring-background",
                      // Only a question has the colour
                      id === "home" ? "bg-warning" : "bg-foreground"
                    )}
                  />
                )}
              </span>
              <span className="sr-only">
                {label}
                {count > 0 && (id === "home" ? `, ${count} waiting on you` : `, ${count} new`)}
              </span>
              <Tap />
            </button>
          );
        })}
      </div>
    </nav>
  );
}
