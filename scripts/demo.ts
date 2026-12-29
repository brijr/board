/**
 * Demo boards for editing the UI: fake data, in memory, rebuilt and reloaded on
 * save. Never touches dist/web, ~/.board or T3, so it is safe next to a live hub.
 */
import { watch } from "node:fs";
import { networkInterfaces } from "node:os";
import { rm } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { fill, minutesAgo as ago, PretendT3, projectsIn } from "../demo/fill";
import { type DemoPost, type DemoThread, history, idleThreads, questions, stuck, tasks, threads, todos } from "../demo/posts";
import { startBoardServer } from "../src/server/index";
import { whereToListen } from "../src/server/network";
import { peersIn, PeerLookup } from "../src/server/peers";
import { inviteLink } from "../src/shared/access";
import { getTailscaleInfo } from "../src/shared/tailscale";
import type { T3SignInStatus } from "../src/shared/types";
import { buildWeb } from "./build-web";
import { drawShot, logos } from "./demo-shots";
import { sniffImage } from "../src/server/images";

const { values: flags } = parseArgs({
  options: {
    port: { type: "string", default: "4400" },
    host: { type: "string", default: "127.0.0.1" },
    // The app as it is released, which phones keep and open without the network
    release: { type: "boolean", default: false },
  },
});

const root = path.resolve(import.meta.dir, "..");
const webDir = path.join(root, "dist", "demo");
/** Folders for the made-up projects, with only a logo in them. */
const projectsDir = path.join(root, "dist", "demo-projects");

interface Scenario {
  name: string;
  about: string;
  posts: DemoPost[];
  threads: DemoThread[];
  /** Other machines, and what you let Board do on each. */
  machines?: Array<[string, T3SignInStatus]>;
  /** Keep new work arriving. */
  live?: boolean;
}

const scenarios: Scenario[] = [
  {
    name: "busy",
    about: "questions, tasks, running threads, and a long feed",
    posts: [...questions, ...todos, ...tasks, ...history],
    threads: [...threads, ...idleThreads],
  },
  {
    name: "calm",
    machines: [
      ["laptop", { state: "ended", until: ago(2 * 24 * 60) }],
      ["mini", { state: "off" }],
      ["office", { state: "partly", until: ago(-12 * 24 * 60) }],
    ],
    about: "nothing waiting, agents working",
    posts: history,
    threads: [
      { title: "Running full integration suite — 72/72 passing", age: 0, projectTitle: "api", provider: "claude", subagentCount: 3, latestMessage: "Verifying webhook delivery retries across all cases" },
      { title: "Updating tailnet setup guide", age: 2, projectTitle: "docs", provider: "antigravity", latestMessage: "Adding tsnet HTTPS examples and curl installer docs" },
      ...idleThreads,
    ],
  },
  { name: "empty", about: "first run, no data", posts: [], threads: [] },
  { name: "live", about: "something new every few seconds, and answers that didn't get there", posts: [...stuck, ...history], threads: idleThreads, live: true },
];

// ---------------------------------------------------------------- boards

// As `board up` does it: nobody gets in from another network without a key, to a demo either
const listening = whereToListen({
  bind: flags.host,
  usual: "127.0.0.1",
  tailscaleIps: [(await getTailscaleInfo()).ipv4 ?? ""],
  own: Object.values(networkInterfaces()).flatMap((all) => (all ?? []).map(({ address }) => address)),
});
if (listening.refused) {
  console.error(listening.refused);
  process.exit(1);
}

function startScenario(s: Scenario, port: number): string {
  const { hub, access, network } = startBoardServer({
    port,
    hostname: listening.hostname,
    network: listening.network && { ...listening.network, unnamed: true },
    dbPath: ":memory:",
    hubHost: "studio",
    webDir,
    // No phone of yours in it, so the first browser counts and can change everything
    peers: flags.host === "127.0.0.1" ? new PeerLookup(async () => peersIn({})) : undefined,
  });
  // The sign-in is by port, and here each one is a board of its own
  void network?.ready.then(() => {
    for (const url of network.addresses()) console.log(`${s.name}: ${inviteLink(url, access.invite())}`);
  });
  const url = `http://${listening.hostname}:${port}`;

  const activeAges = fill(hub, s.posts, {
    picture: (shot) => {
      const bytes = drawShot(shot);
      return hub.db.saveImage(bytes, sniffImage(bytes)!).id;
    },
  });
  if (s.posts.length === 0) return url;

  const projects = projectsIn(projectsDir);
  void hub.logos.look(projects);
  const t3 = new PretendT3(hub, PretendT3.begin(s.threads), {
    projects,
    signIn: { state: "on", until: ago(-29 * 24 * 60) },
    machines: s.machines,
    onSent: (_, text) => {
      const asked = /^\[Board reply to post:(\w+)\][^]*Still needed\?/.exec(text)?.[1];
      const post = asked && hub.db.getPost(asked);
      if (post) {
        setTimeout(() => hub.createReply({ postId: post.id, author: post.agent, message: "Yes, it is the last thing before Friday.", source: "mcp" }), 4000);
      }
    },
  });
  const sync = () => {
    // Agents drop off after a while unless they keep checking in
    for (const [postId, age] of activeAges) {
      hub.db.db.query("UPDATE presence SET updated_at = ?1 WHERE post_id = ?2").run(ago(age), postId);
    }
    t3.sync();
  };

  sync();
  setInterval(sync, 15_000);
  if (s.live) {
    let n = 0;
    const repos = ["api", "storefront", "docs", "mobile"];
    setInterval(() => {
      const repo = repos[n % 4]!;
      const worker = { agent: `worker-${n % 12}`, host: "studio", repo, source: "mcp" as const };
      const step = n++ % 6;
      if (step === 1) {
        hub.createPost({ ...worker, agent: "claude", state: "needs-you", topic: `Release ${n}`, message: "Ship this to everyone, or hold it for review?", choices: ["Ship it", "Hold"] });
      } else if (step === 3) {
        void hub.runT3Action({ action: "start", project: repo, title: `Thread ${n}: tidy up the ${repo} tests` });
      } else if (step === 5) {
        hub.createPost({ ...worker, agent: `worker-${(n + 5) % 12}`, state: "done", message: `Finished task ${n}. All checks green.` });
      } else {
        hub.createPost({ ...worker, state: "working", message: `Starting task ${n} in ${repo}` });
      }
    }, 5000);
  }
  return url;
}

// ---------------------------------------------------------------- build

const RELOAD = `<script>
  let build;
  setInterval(async () => {
    const next = await fetch("/build.json").then((r) => r.text()).catch(() => build);
    if (build !== undefined && next !== build) {
      sessionStorage.setItem("demo-scroll", scrollY);
      location.reload();
    }
    build = next;
  }, 500);
  // The page is empty until data arrives, so the browser can't restore scroll itself
  const scroll = Number(sessionStorage.getItem("demo-scroll"));
  sessionStorage.removeItem("demo-scroll");
  if (scroll) {
    const started = Date.now();
    const restore = () => {
      scrollTo(0, scroll);
      if (scrollY < scroll && Date.now() - started < 2000) requestAnimationFrame(restore);
    };
    restore();
  }
</script>`;

async function build(): Promise<void> {
  const started = performance.now();
  try {
    await buildWeb(webDir, { dev: !flags.release });
    if (flags.release) return;
    const index = Bun.file(path.join(webDir, "index.html"));
    await Bun.write(index, (await index.text()).replace("</body>", `${RELOAD}</body>`));
    await Bun.write(path.join(webDir, "build.json"), String(Date.now()));
    console.log(`Built in ${Math.round(performance.now() - started)}ms`);
  } catch (err) {
    // Keep serving the last good build
    console.error(err);
  }
}

await rm(webDir, { recursive: true, force: true });
for (const [id, svg] of Object.entries(logos)) await Bun.write(path.join(projectsDir, id, "icon.svg"), svg);
await build();

let building = false;
let dirty = false;
async function rebuild() {
  if (building) {
    dirty = true;
    return;
  }
  building = true;
  do {
    dirty = false;
    await build();
  } while (dirty);
  building = false;
}

let timer: Timer | undefined;
for (const dir of flags.release ? [] : ["src/web", "src/shared"]) {
  watch(path.join(root, dir), { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => void rebuild(), 60);
  });
}

console.log("\nDemo boards (fake data, reset on restart):");
scenarios.forEach((s, i) => {
  console.log(`  ${startScenario(s, Number(flags.port) + i)}  ${s.name}: ${s.about}`);
});
console.log(flags.release ? "\nCtrl+C stops.\n" : "\nEdit src/web and save; the page reloads itself. Ctrl+C stops.\n");
