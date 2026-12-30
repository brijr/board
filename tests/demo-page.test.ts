import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildWeb } from "../scripts/build-web";

test("the demo's page asks for no service worker, which it doesn't have", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "board-demo-page-"));
  try {
    const asks = async (demo: boolean) => {
      await buildWeb(path.join(dir, String(demo)), { demo });
      return readFileSync(path.join(dir, String(demo), "main.js"), "utf8").match(/serviceWorker\.register\(/g)?.length;
    };
    // The other one is for turning notifications on, which the demo doesn't offer
    expect(await Promise.all([asks(false), asks(true)])).toEqual([2, 1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
