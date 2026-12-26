import { useEffect } from "react";
import { inApp, tellApp } from "./native";

export type Tab = "home" | "search" | "settings";

/**
 * The iPhone app draws the tabs itself, over the page, and the page says what is in them. Either can be
 * older than the other, so neither takes the other's word for granted: the app says before the page
 * starts that it has them, or the page keeps its own, and it shows them only once the page has sent
 * a `tabs`. The other side is ios/Shared/Tabs.swift.
 */
export const appHasTabs = (): boolean => inApp() && (globalThis as { bodoTabs?: unknown }).bodoTabs === true;

/** A tap on one of the app's tabs, named in its `detail`. */
export const TAB_EVENT = "bodo:tab";

export interface AppTabs {
  current: Tab;
  /** Questions waiting on Home, marked while you are somewhere else. */
  waiting: number;
  shown: boolean;
}

export const tellTabs = ({ current, waiting, shown }: AppTabs): void =>
  tellApp("tabs", { current, waiting: current === "home" ? 0 : waiting, shown });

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
