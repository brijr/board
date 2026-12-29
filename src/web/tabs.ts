import { useEffect } from "react";
import { inApp, tellApp } from "./native";

/** The feed is called what it was at first, since the iPhone app and this page can each be older than the other. */
export type Tab = "home" | "tasks" | "search" | "settings";

/** The tabs in their order, by the names people read. */
export const TABS: ReadonlyArray<{ id: Tab; label: string }> = [
  { id: "home", label: "Feed" },
  { id: "tasks", label: "Tasks" },
  { id: "search", label: "Search" },
  { id: "settings", label: "Settings" },
];

/** What a tap on a tab does: go there, or from there back to the first page or the top of it. */
export function tabTap(next: Tab, current: Tab, inside: boolean): "go" | "first page" | "top" {
  // Search has a field to type in, also when it is open already
  if (next !== current || next === "search") return "go";
  return inside ? "first page" : "top";
}

/**
 * The iPhone app draws the tabs itself, over the page, and the page says what is in them. Either can be
 * older than the other, so neither takes the other's word for granted: the app says before the page
 * starts that it has them, or the page keeps its own, and it shows them only once the page has sent
 * a `tabs`. An app from before Tasks says only `bodoTabs`, and hears nothing, so the page draws all four
 * where it would have drawn three. The other side is ios/Shared/Tabs.swift.
 */
export const appHasTabs = (): boolean => {
  const app = globalThis as { bodoTabs?: unknown; bodoTasks?: unknown };
  return inApp() && app.bodoTabs === true && app.bodoTasks === true;
};

/** A tap on one of the app's tabs, named in its `detail`. */
export const TAB_EVENT = "bodo:tab";

export interface AppTabs {
  current: Tab;
  /** Questions waiting on the feed, marked while you are somewhere else. */
  waiting: number;
  /** Tasks that agents added since you last looked at them. */
  tasks: number;
  shown: boolean;
}

/** The app shows Tasks only to a page that says how many are new. */
export const tellTabs = ({ current, waiting, tasks, shown }: AppTabs): void =>
  tellApp("tabs", { current, waiting: current === "home" ? 0 : waiting, tasks: current === "tasks" ? 0 : tasks, shown });

let covers = 0;
const listeners = new Set<() => void>();

/** Whether something lies over the page, tabs and all. */
export const isCovered = (): boolean => covers > 0;

export function onCovered(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Puts something over the page until the function it returns is called. */
export function cover(): () => void {
  covers++;
  for (const listener of listeners) listener();
  return () => {
    covers--;
    for (const listener of listeners) listener();
  };
}

/** For what covers the page while it is `open`: the app's tabs would lie on top of it. */
export function useCover(open: boolean): void {
  useEffect(() => (open ? cover() : undefined), [open]);
}
