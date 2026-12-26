import { loadConfig } from "./config";

/** The key for this board: the one you set, or the one you joined it with, which goes nowhere else. */
export function keyFor(url: string): string | undefined {
  if (process.env.BOARD_KEY) return process.env.BOARD_KEY.trim();
  const { key, url: known } = loadConfig();
  return key && known && URL.canParse(known) && new URL(known).origin === new URL(url).origin ? key : undefined;
}

/** `fetch`, with the key that a board on another network asks for. */
export function boardFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const key = keyFor(url);
  if (key) headers.set("authorization", `Bearer ${key}`);
  // It would take the key along to wherever it is sent
  return fetch(url, { ...init, headers, redirect: key ? "error" : init.redirect });
}
