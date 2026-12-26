import { afterEach, expect, test } from "bun:test";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { TabBar } from "../src/web/components/TabBar";
import { appHasTabs, cover, isCovered, onCovered, TAB_EVENT, tellTabs } from "../src/web/tabs";

const page = globalThis as { webkit?: unknown; bodoTabs?: unknown };
let told: object[] = [];

/** An app around the page. It answers what it knows, and nothing to what it doesn't. */
function openInApp() {
  page.webkit = { messageHandlers: { bodo: { postMessage: async (message: object) => void told.push(message) } } };
}

afterEach(() => {
  delete page.webkit;
  delete page.bodoTabs;
  told = [];
});

const bar = () => TabBar({ current: "search", waiting: 2, onSelect: () => {} }) as ReactElement<object, (props: object) => ReactNode>;

type Props = { children?: ReactNode };

/** The tabs in what the page draws. */
const tabsIn = (node: ReactNode): string[] =>
  Children.toArray(node).flatMap((child) =>
    !isValidElement<Props>(child) ? [] : child.type === "button" ? [String(child.key)] : tabsIn(child.props.children)
  );

test("the page keeps its own tabs until the app has said that it draws them", () => {
  const { type: own, props } = bar();
  expect(tabsIn(own(props)).map((key) => key.replace(/\W/g, ""))).toEqual(["home", "search", "settings"]);

  // An app from before it had them
  openInApp();
  expect(appHasTabs()).toBe(false);
  expect(bar().type).toBe(own);

  page.bodoTabs = true;
  expect(appHasTabs()).toBe(true);
  expect(bar().type).not.toBe(own);

  // Something else by that name, in a browser
  delete page.webkit;
  expect(appHasTabs()).toBe(false);
  expect(bar().type).toBe(own);
});

test("the app hears which tab is picked, and marks Home only while you are elsewhere", () => {
  openInApp();
  tellTabs({ current: "search", waiting: 2, shown: true });
  tellTabs({ current: "home", waiting: 2, shown: false });
  expect(told).toEqual([
    { name: "tabs", current: "search", waiting: 2, shown: true },
    { name: "tabs", current: "home", waiting: 0, shown: false },
  ]);
});

test("the tabs come back once nothing covers the page", () => {
  let heard = 0;
  const stop = onCovered(() => heard++);
  const post = cover();
  const picture = cover();
  expect(isCovered()).toBe(true);
  picture();
  expect(isCovered()).toBe(true);
  post();
  expect(isCovered()).toBe(false);
  expect(heard).toBe(4);
  stop();
  cover()();
  expect(heard).toBe(4);
});

test("app and page use the same names", async () => {
  const swift = await Bun.file(new URL("../ios/Shared/Tabs.swift", import.meta.url)).text();
  const announce = /static let announce = "(.+)"/.exec(swift)![1]!;
  openInApp();
  new Function("window", announce)(globalThis);
  expect(appHasTabs()).toBe(true);
  expect(swift).toContain(`CustomEvent('${TAB_EVENT}'`);
  expect(/enum Tab:.*\{ case (.+) \}/.exec(swift)![1]!.split(", ")).toEqual(["home", "search", "settings"]);
});
