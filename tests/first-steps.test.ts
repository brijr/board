/** What somebody sees who has just installed Board. */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import type { AccessState } from "../src/shared/access";
import { isOnlyHere } from "../src/web/access";
import { Ready } from "../src/web/components/FirstScreen";

const real = { window: globalThis.window };
afterEach(() => {
  if (real.window === undefined) delete (globalThis as { window?: unknown }).window;
  else globalThis.window = real.window;
});
const openedAt = (origin: string) => Object.assign(globalThis, { window: { location: { origin } } });
const text = (html: string) => html.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("a board that nobody has used yet", () => {
  const says = (boardUrl: string, access: Partial<AccessState> | null = {}) =>
    text(renderToString(createElement(Ready, { boardUrl, access: access && { addresses: [], you: null, entries: [], ...access }, onConnect: () => {} })));
  const ONLY = "Only this computer can open Board so far.";

  test("on a tailnet it asks for the agents there", () => {
    const said = says("https://studio.example.ts.net");
    expect(said).toContain("Point any agent on your tailnet at it, and updates, active T3 threads and decisions needing your input appear here live.");
    expect(said).not.toContain(ONLY);
  });

  test("on this computer alone it says so, and what changes that", () => {
    openedAt("http://localhost:3333");
    for (const access of [{}, null]) {
      const said = says("http://127.0.0.1:3333", access);
      expect(said).toContain("Point any agent on this computer at it");
      expect(said).toContain(ONLY);
      expect(said).toMatch(/start Tailscale and restart Board, or .* Other networks\./);
      expect(said).not.toContain("tailnet");
    }
  });

  test("open to another network it says neither", () => {
    openedAt("http://127.0.0.1:3333");
    const lan = ["https://192.0.2.10:3333"];
    for (const said of [says("http://127.0.0.1:3333", { addresses: lan }), says(lan[0]!, { addresses: lan, you: "d1" })]) {
      expect(said).toContain("Point any agent on your network at it");
      expect(said).not.toContain(ONLY);
    }
    // Something in front of it that Board doesn't know of
    openedAt("https://board.example.com");
    expect(says("http://127.0.0.1:3333")).not.toContain(ONLY);
  });

  test("knows an address of its own computer in every way it is written", () => {
    expect(["http://127.0.0.1:3333", "http://localhost:3333", "http://[::1]:3333"].map(isOnlyHere)).toEqual([true, true, true]);
    expect(["https://studio.example.ts.net", "http://192.0.2.10:3333", "http://100.64.0.1:3333"].map(isOnlyHere)).toEqual([false, false, false]);
  });
});
