/** Builds the page and the pictures of the demo that anybody can try. What runs behind it is in demo/worker.ts. */
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { publicPosts, reactions } from "../demo/public";
import { type Pictures, pictureName } from "../demo/visit";
import { lucideSvg } from "../src/server/icons";
import { imageId } from "../src/server/image-files";
import { sniffImage } from "../src/server/images";
import { onePage } from "../src/server/web";
import { buildWeb } from "./build-web";
import { drawShot } from "./demo-shots";

const root = path.resolve(import.meta.dir, "..");
/** Everything in `site` is a file anybody can ask for. */
export const demoDir = path.join(root, "dist", "demo-site");
const site = path.join(demoDir, "site");

/** Every picture that the made-up agents show, drawn once. */
export function drawPictures(): { pictures: Pictures; files: Map<string, Uint8Array> } {
  const pictures: Pictures = {};
  const files = new Map<string, Uint8Array>();
  const says = reactions.flatMap(({ answers }) => Object.values(answers));
  const found = publicPosts.flatMap(({ found }) => (found?.shot ? [found.shot] : []));
  for (const shot of [...[...publicPosts, ...says].flatMap(({ shots }) => shots ?? []), ...found]) {
    const bytes = drawShot(shot);
    const id = imageId(bytes);
    pictures[pictureName(shot)] = { id, ...sniffImage(bytes)! };
    files.set(id, bytes);
  }
  return { pictures, files };
}

/** The two projects that picked one in T3. */
const ICONS = ["server", "shopping-bag"];

if (import.meta.main) {
  await rm(demoDir, { recursive: true, force: true });
  await buildWeb(site);
  // Without it a visitor always has the newest page, and nothing of the demo stays behind in their browser
  await rm(path.join(site, "sw.js"));

  const text = (name: string) => Bun.file(path.join(site, name)).text();
  await Bun.write(path.join(site, "app.html"), onePage(await text("index.html"), await text("styles.css"), await text("main.js"))!);

  const { pictures, files } = drawPictures();
  await Bun.write(path.join(demoDir, "pictures.json"), JSON.stringify(pictures));
  await mkdir(path.join(site, "api"), { recursive: true });
  for (const [id, bytes] of files) await Bun.write(path.join(site, "api", "images", id), bytes);
  for (const name of ICONS) await Bun.write(path.join(site, "api", "icons", `${name}.svg`), (await lucideSvg(name))!);
  await Bun.write(
    path.join(site, "_headers"),
    `/*
  X-Robots-Tag: noindex
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
/api/images/*
  Content-Type: image/png
  Cache-Control: public, max-age=31536000, immutable
`
  );
  console.log(`Built the demo's page and ${files.size} pictures.`);
}
