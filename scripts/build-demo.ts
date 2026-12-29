/** Builds the page and the pictures of the demo that anybody can try. What runs behind it is in demo/worker.ts. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { arrivals, publicPosts, reactions } from "../demo/public";
import { ALONE, type Pictures, pictureName } from "../demo/visit";
import { lucideSvg } from "../src/server/icons";
import { imageId } from "../src/server/image-files";
import { sniffImage } from "../src/server/images";
import { type FoundLogo, readLogo } from "../src/server/logos";
import { onePage } from "../src/server/web";
import { buildWeb } from "./build-web";
import { drawShot, logos } from "./demo-shots";

const root = path.resolve(import.meta.dir, "..");
/** Everything in `site` is a file anybody can ask for. */
export const demoDir = path.join(root, "dist", "demo-site");
const site = path.join(demoDir, "site");

/** Every picture that the made-up agents show, drawn once. */
export function drawPictures(): { pictures: Pictures; files: Map<string, Uint8Array> } {
  const pictures: Pictures = {};
  const files = new Map<string, Uint8Array>();
  const says = [...arrivals.map(({ post }) => post), ...reactions.flatMap(({ answers }) => Object.values(answers))];
  const shown = [...publicPosts, ...says].flatMap(({ shots = [], found }) => (found?.shot ? [...shots, found.shot] : shots));
  for (const shot of shown) {
    const bytes = drawShot(shot);
    const id = imageId(bytes);
    pictures[pictureName(shot)] = { id, ...sniffImage(bytes)! };
    files.set(id, bytes);
  }
  return { pictures, files };
}

/** The logos of the made-up projects, as Board reads one from a project's folder. */
export async function drawLogos(): Promise<Record<string, FoundLogo>> {
  const folder = await mkdtemp(path.join(tmpdir(), "board-demo-logos-"));
  try {
    const read = Object.entries(logos).map(async ([project, svg]) => {
      const file = path.join(folder, `${project}.svg`);
      await Bun.write(file, svg);
      return [project, (await readLogo(file))!] as const;
    });
    return Object.fromEntries(await Promise.all(read));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** What goes with the files, which Cloudflare sends without asking the demo. */
export const HEADERS = `/*
  X-Robots-Tag: noindex
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
${Object.entries(ALONE).map(([name, value]) => `  ${name}: ${value}`).join("\n")}
/api/images/*
  Content-Type: image/png
  Cache-Control: public, max-age=31536000, immutable
/api/logos/*
  Content-Type: image/svg+xml
  Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox
  Cache-Control: public, max-age=31536000, immutable
`;

/** The two projects that picked one in T3. */
const ICONS = ["server", "shopping-bag"];

if (import.meta.main) {
  await rm(demoDir, { recursive: true, force: true });
  await buildWeb(site);
  // Without it a visitor always has the newest page
  await rm(path.join(site, "sw.js"));

  const text = (name: string) => Bun.file(path.join(site, name)).text();
  await Bun.write(path.join(site, "app.html"), onePage(await text("index.html"), await text("styles.css"), await text("main.js"))!);

  const { pictures, files } = drawPictures();
  await Bun.write(path.join(demoDir, "pictures.json"), JSON.stringify(pictures));
  await mkdir(path.join(site, "api"), { recursive: true });
  for (const [id, bytes] of files) await Bun.write(path.join(site, "api", "images", id), bytes);
  for (const name of ICONS) await Bun.write(path.join(site, "api", "icons", `${name}.svg`), (await lucideSvg(name))!);
  const found = await drawLogos();
  for (const { id, bytes } of Object.values(found)) await Bun.write(path.join(site, "api", "logos", id), bytes);
  const shown = Object.entries(found).map(([project, { id, size, shade, plain }]) => [project, { id, size, shade, plain }]);
  await Bun.write(path.join(demoDir, "logos.json"), JSON.stringify(Object.fromEntries(shown)));
  await Bun.write(path.join(site, "_headers"), HEADERS);
  console.log(`Built the demo's page and ${files.size} pictures.`);
}
