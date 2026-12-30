/** What somebody sees who has just installed Board: the empty board, and how to get the iPhone app. */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import type { AccessState } from "../src/shared/access";
import { setupPrompt } from "../src/shared/prompt";
import { isOnlyHere } from "../src/web/access";
import { lineToPaste, Ready } from "../src/web/components/FirstScreen";
import { codeRows, IphoneApp } from "../src/web/components/IphoneApp";
import { type AppOffer, findOffer, GET_APP } from "../src/web/iphone";

const real = { fetch: globalThis.fetch, agent: Object.getOwnPropertyDescriptor(navigator, "userAgent"), window: globalThis.window };
afterEach(() => {
  globalThis.fetch = real.fetch;
  if (real.agent) Object.defineProperty(navigator, "userAgent", real.agent);
  else delete (navigator as { userAgent?: string }).userAgent;
  if (real.window === undefined) delete (globalThis as { window?: unknown }).window;
  else globalThis.window = real.window;
});
const openedAt = (origin: string) => Object.assign(globalThis, { window: { location: { origin } } });
const text = (html: string) => html.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("a board that nobody has used yet", () => {
  const says = (boardUrl: string, access: Partial<AccessState> | null = {}) =>
    text(renderToString(createElement(Ready, { boardUrl, access: access && { addresses: [], you: null, entries: [], ...access }, onConnect: () => {} })));
  const ONLY = "Only this computer can open Board so far.";

  test("on a tailnet it asks for an agent on your computers, without that word", () => {
    const said = says("https://studio.example.ts.net");
    expect(said).toContain("Paste one line into any agent on your computers. Its updates and questions then show up here.");
    expect(said).not.toContain(ONLY);
    expect(said).not.toMatch(/tailnet|T3/);
  });

  test("on this computer alone it says so, and what changes that", () => {
    openedAt("http://localhost:3333");
    for (const access of [{}, null]) {
      const said = says("http://127.0.0.1:3333", access);
      expect(said).toContain("Paste one line into any agent on this computer.");
      expect(said).toContain(ONLY);
      expect(said).toMatch(/start Tailscale and restart Board, or .* Other networks\./);
      expect(said).not.toMatch(/tailnet|T3/);
    }
  });

  test("open to another network it says neither", () => {
    openedAt("http://127.0.0.1:3333");
    const lan = ["https://192.0.2.10:3333"];
    // The line without a key only works on this computer
    expect(says("http://127.0.0.1:3333", { addresses: lan })).toContain("any agent on this computer.");
    expect(says(lan[0]!, { addresses: lan, you: "d1" })).toContain("any agent on your network.");
    for (const said of [says("http://127.0.0.1:3333", { addresses: lan }), says(lan[0]!, { addresses: lan, you: "d1" })]) {
      expect(said).not.toContain(ONLY);
    }
    // Something in front of it that Board doesn't know of
    openedAt("https://board.example.com");
    expect(says("http://127.0.0.1:3333")).not.toContain(ONLY);
  });

  test("copies the line that Settings copies, unless it needs a key", () => {
    openedAt("http://localhost:3333");
    const access: AccessState = { addresses: ["https://192.0.2.10:3333"], you: null, entries: [] };
    expect(lineToPaste("https://studio.example.ts.net", null)).toBe(setupPrompt("https://studio.example.ts.net"));
    expect(lineToPaste("http://127.0.0.1:3333", access)).toBe(setupPrompt("http://localhost:3333"));
    expect(lineToPaste("https://192.0.2.10:3333", { ...access, you: "d1" })).toBeNull();
  });

  test("knows an address of its own computer in every way it is written", () => {
    expect(["http://127.0.0.1:3333", "http://localhost:3333", "http://[::1]:3333"].map(isOnlyHere)).toEqual([true, true, true]);
    expect(["https://studio.example.ts.net", "http://192.0.2.10:3333", "http://100.64.0.1:3333"].map(isOnlyHere)).toEqual([false, false, false]);
  });
});

describe("the iPhone app", () => {
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)";
  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
  const offered = (agent: string, push: object | null, you: string | null = null) => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: agent });
    globalThis.fetch = (async (at: string) =>
      at === "/api/access" ? Response.json({ addresses: [], you, entries: [] }) : push ? Response.json(push) : new Response("no", { status: 403 })) as unknown as typeof fetch;
    return findOffer();
  };
  const NEW = { app: false, relay: "push.board.systems" };

  test("is offered on every board that can send to the copy from TestFlight, which a new one can", async () => {
    expect(await offered(IPHONE, NEW)).toEqual({ onPhone: true, fromTestFlight: true });
    expect(await offered(MAC, NEW)).toEqual({ onPhone: false, fromTestFlight: true });
    // One that sends with a key of its own reaches the app its owner built
    expect(await offered(IPHONE, { app: true })).toEqual({ onPhone: true, fromTestFlight: false });
    expect(await offered(MAC, { app: true })).toBeNull();
  });

  test("isn't offered where it wouldn't work", async () => {
    expect(await offered("Mozilla/5.0 (Linux; Android 16)", NEW)).toBeNull();
    // It can't sign in with a key
    expect(await offered(IPHONE, NEW, "d1")).toBeNull();
    // The demo, and a part of a board
    expect(await offered(IPHONE, { app: false })).toBeNull();
    expect(await offered(IPHONE, null)).toBeNull();
  });

  const draw = (offer: AppOffer, boardUrl = "https://studio.example.ts.net") => {
    openedAt(boardUrl);
    return renderToString(createElement(IphoneApp, { offer, boardUrl }));
  };

  test("on an iPhone there is a way to get it and one to open this board in it", () => {
    const html = draw({ onPhone: true, fromTestFlight: true });
    expect([...html.matchAll(/href="([^"]+)"/g)].map(([, to]) => to)).toEqual([GET_APP, "bodo://connect?url=https%3A%2F%2Fstudio.example.ts.net"]);
    expect(draw({ onPhone: true, fromTestFlight: false })).not.toContain(GET_APP);
  });

  test("on a computer it is about the phone, and nothing there opens the app", () => {
    const html = draw({ onPhone: false, fromTestFlight: true });
    expect(text(html)).toContain("Board for iPhone");
    expect(html).not.toContain("bodo://");
  });

  /** Reads a code of 29 by 29 squares as a camera does, without its way to make up for dirt. */
  test("the code for the camera leads to it", () => {
    const at = codeRows();
    const size = at.length;
    expect([size, ...new Set(at.map((row) => row.length))]).toEqual([29, 29]);
    const format = [0, 1, 2, 3, 4, 5].reduce((sum, x) => (sum << 1) | Number(at[8]![x]), 0) ^ 0b101010;
    const mask = [
      (y: number, x: number) => (y + x) % 2, (y: number) => y % 2, (_: number, x: number) => x % 3, (y: number, x: number) => (y + x) % 3,
      (y: number, x: number) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2, (y: number, x: number) => ((y * x) % 2) + ((y * x) % 3),
      (y: number, x: number) => (((y * x) % 2) + ((y * x) % 3)) % 2, (y: number, x: number) => (((y + x) % 2) + ((y * x) % 3)) % 2,
    ][(format >> 1) & 7]!;
    const isFixed = (y: number, x: number) =>
      y === 6 || x === 6 || (y < 9 && (x < 9 || x >= size - 8)) || (y >= size - 8 && x < 9) || (Math.abs(y - 22) <= 2 && Math.abs(x - 22) <= 2);
    let bits = "";
    for (let right = size - 1, up = true; right > 0; right -= right === 8 ? 3 : 2, up = !up) {
      for (let i = 0; i < size; i++) {
        const y = up ? size - 1 - i : i;
        for (const x of [right, right - 1]) if (!isFixed(y, x)) bits += at[y]![x] !== (mask(y, x) === 0) ? "1" : "0";
      }
    }
    // Bytes, how many, and then each of them
    const [kind, count] = [bits.slice(0, 4), parseInt(bits.slice(4, 12), 2)];
    const said = Array.from({ length: count }, (_, i) => String.fromCharCode(parseInt(bits.slice(12 + 8 * i, 20 + 8 * i), 2))).join("");
    expect([kind, said]).toEqual(["0100", GET_APP]);
  });
});
