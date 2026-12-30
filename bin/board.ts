#!/usr/bin/env bun
import {
  runActive,
  runPost,
  runReply,
  runResolve,
  runTake,
  runSetUrl,
  runTail,
  runWatch,
} from "../src/cli/commands";
import { runAccess, runNetwork } from "../src/cli/access";
import { runJoin } from "../src/cli/join";
import { runServiceCommand } from "../src/cli/service";
import { runUp } from "../src/cli/up";
import { ansi, renderHeaderBox, sectionLabel } from "../src/cli/ui";
import { isValidWorkState } from "../src/server/hub";
import type { WorkState } from "../src/shared/types";

const BOOLEAN_FLAGS = new Set([
  "help",
  "json",
  "notify",
  "multi-select",
  "no-tailscale",
  "no-t3",
  "service",
  "no-prompt",
  "keep-open",
]);

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next && !next.startsWith("-")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-n" && argv[i + 1]) {
      flags.limit = argv[i + 1]!;
      i++;
    } else if (arg === "-h") {
      flags.help = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function printHelp() {
  console.log("");
  console.log(
    renderHeaderBox({
      title: "BOARD",
      subtitle: "v0.1.0",
      right: "agent server for your own network",
    })
  );
  console.log("");
  console.log(sectionLabel("Commands"));
  console.log(`  ${ansi.bold("board up")} [options]                   Start hub, /mcp, web UI & local T3 watcher`);
  console.log(`  ${ansi.bold("board join")} <hub-url>                 Mirror local T3 from another machine`);
  console.log(`  ${ansi.bold("board watch")} [--for <agent>] [--exec <cmd>] Stream live activity (or wake an agent)`);
  console.log(`  ${ansi.bold("board watch")} --for <agent> --rex-block <id>   Deliver answers to a dedicated agent pane`);
  console.log(`  ${ansi.bold("board active")} [--repo X] [--host Y]   Show Needs You & active work`);
  console.log(`  ${ansi.bold("board post")} "<msg>" [--state ...] [--rex-block <id> --rex-session <label>]`);
  console.log(`  ${ansi.bold("board tail")} [-n 20] [--repo X]        Show recent stream updates`);
  console.log(`  ${ansi.bold("board reply")} <post-id> "<msg>"        Reply to a post (resolves needs-you)`);
  console.log(`  ${ansi.bold("board take")} <post-id>                 Take a handoff before starting on it (--author <agent>)`);
  console.log(`  ${ansi.bold("board resolve")} <post-id>              Mark a question answered or a handoff finished (a task needs --author <agent>)`);
  console.log(`  ${ansi.bold("board service")} install|uninstall|status|restart`);
  console.log(`  ${ansi.bold("board config set-url")} <hub-url>       Save default hub URL`);
  console.log(`  ${ansi.bold("board network")} on|off                 Open it to your other private networks, with keys`);
  console.log(`  ${ansi.bold("board access")} add|add-machine|invite|remove|check   Let an agent, a machine or yourself in, and say who may answer`);
  console.log("");
  console.log(sectionLabel("Up Options"));
  console.log(`  ${ansi.dim("--name <host>")}       Expose as https://<host>.<tailnet>.ts.net via tsnet ${ansi.dim("(or two: board,bodo)")}`);
  console.log(`  ${ansi.dim("--url <public-url>")}  Advertise a custom public URL (skips tailscale serve)`);
  console.log(`  ${ansi.dim("--port <num>")}        Local HTTP port ${ansi.dim("(default 3333)")}`);
  console.log(`  ${ansi.dim("--https-port <num>")}  Tailscale Serve HTTPS port ${ansi.dim("(default 8443)")}`);
  console.log(`  ${ansi.dim("--bind <ip>")}         Address to listen on ${ansi.dim("(default 127.0.0.1). Other networks need a key")}`);
  console.log(`  ${ansi.dim("--network [ip]")}      Open to other private networks for this run ${ansi.dim("(everyone there needs a key)")}`);
  console.log(`  ${ansi.dim("--no-tailscale")}      Do not configure tailscale serve`);
  console.log(`  ${ansi.dim("--no-t3")}             Disable local T3 watcher`);
  console.log(`  ${ansi.dim("--notify")}            Enable macOS notifications for needs-you / blocked`);
  console.log(`  ${ansi.dim("--db <path>")}         Custom SQLite path ${ansi.dim("(default ~/.board/board.sqlite)")}`);
  console.log("");
  console.log(sectionLabel("Post Options"));
  console.log(`  ${ansi.dim("--state <state>")}     working | blocked | needs-you | todo | done | note`);
  console.log(`  ${ansi.dim("--choices <a,b>")}     Comma-separated quick-tap choices (for needs-you)`);
  console.log(`  ${ansi.dim("--multi-select")}      The human may pick several choices`);
  console.log(`  ${ansi.dim("--recommended <a>")}   The choice you would pick`);
  console.log(`  ${ansi.dim("--image <a.png,b.png>")} Attach screenshots ${ansi.dim("(up to 8)")}`);
  console.log(`  ${ansi.dim("--details <text>")}    Longer steps or context behind the message`);
  console.log(`  ${ansi.dim("--to <agent>")}        Direct a handoff to a specific agent`);
  console.log(`  ${ansi.dim("--agent <name>")}      Agent label`);
  console.log(`  ${ansi.dim("--repo <name>")}       Override inferred git repo`);
  console.log(`  ${ansi.dim("--branch <name>")}     Override inferred git branch`);
  console.log(`  ${ansi.dim("--url <hub-url>")}     Override the hub URL`);
  console.log("");
}

const { positional, flags } = parseArgs(process.argv.slice(2));
const cmd = positional[0];

if (!cmd || cmd === "help" || flags.help) {
  printHelp();
  process.exit(0);
}

for (const flag of ["rex-block", "rex-session"]) {
  if (flags[flag] !== undefined && !strFlag(flags, flag)?.trim()) {
    console.error(`--${flag} requires a value.`);
    process.exit(1);
  }
}

switch (cmd) {
  case "up": {
    await runUp({
      port: Number(strFlag(flags, "port") || 3333),
      httpsPort: Number(strFlag(flags, "https-port") || 8443),
      tailscale: !flags["no-tailscale"],
      t3: !flags["no-t3"],
      notify: Boolean(flags.notify),
      service: Boolean(flags.service),
      noPrompt: Boolean(flags["no-prompt"]),
      dbPath: strFlag(flags, "db"),
      name: strFlag(flags, "name"),
      url: strFlag(flags, "url"),
      bind: strFlag(flags, "bind"),
      network: flags.network === true || strFlag(flags, "network") || undefined,
    });
    break;
  }

  case "service": {
    await runServiceCommand(positional[1], {
      port: strFlag(flags, "port") ? Number(strFlag(flags, "port")) : undefined,
      httpsPort: strFlag(flags, "https-port") ? Number(strFlag(flags, "https-port")) : undefined,
      tailscale: flags["no-tailscale"] ? false : undefined,
      t3: flags["no-t3"] ? false : undefined,
      notify: flags.notify ? true : undefined,
      dbPath: strFlag(flags, "db"),
      name: strFlag(flags, "name"),
      url: strFlag(flags, "url"),
      bind: strFlag(flags, "bind"),
      network: flags.network === true || strFlag(flags, "network") || undefined,
    });
    break;
  }

  case "join": {
    const hubUrl = positional[1];
    if (!hubUrl) {
      console.error("Usage: board join <hub-url>   (from a network that needs a key: BOARD_KEY=<key> board join <hub-url>)");
      process.exit(1);
    }
    await runJoin({
      hubUrl,
      port: Number(strFlag(flags, "port") || 3334),
      host: strFlag(flags, "host"),
      bind: strFlag(flags, "bind"),
      key: strFlag(flags, "key"),
    });
    break;
  }

  case "network": {
    await runNetwork(positional[1], {
      address: positional[2],
      cert: strFlag(flags, "cert"),
      certKey: strFlag(flags, "cert-key"),
      port: Number(strFlag(flags, "port") || 3333),
    });
    break;
  }

  case "access": {
    await runAccess(positional[1], positional.slice(2).join(" ").trim(), {
      dbPath: strFlag(flags, "db"),
      port: Number(strFlag(flags, "port") || 3333),
      url: strFlag(flags, "url"),
    });
    break;
  }

  case "watch": {
    await runWatch({
      url: strFlag(flags, "url"),
      forAgent: strFlag(flags, "for"),
      rexBlock: strFlag(flags, "rex-block"),
      host: strFlag(flags, "host"),
      exec: strFlag(flags, "exec"),
      json: Boolean(flags.json),
    });
    break;
  }

  case "post": {
    const message = positional.slice(1).join(" ").trim();
    if (!message) {
      console.error('Usage: board post "<message>" [--state working|blocked|needs-you|todo|done|note]');
      process.exit(1);
    }
    const rawState = strFlag(flags, "state") || "note";
    if (!isValidWorkState(rawState)) {
      console.error(
        `Invalid --state "${rawState}". Expected one of: working, blocked, needs-you, todo, done, note.`
      );
      process.exit(1);
    }
    const state: WorkState = rawState;
    const rawChoices = strFlag(flags, "choices");
    const choices = rawChoices
      ? rawChoices
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    await runPost({
      message,
      details: strFlag(flags, "details"),
      state,
      agent: strFlag(flags, "agent"),
      rexBlock: strFlag(flags, "rex-block"),
      rexSession: strFlag(flags, "rex-session"),
      host: strFlag(flags, "host"),
      repo: strFlag(flags, "repo"),
      branch: strFlag(flags, "branch"),
      topic: strFlag(flags, "topic"),
      to: strFlag(flags, "to"),
      choices,
      multiSelect: flags["multi-select"] === true,
      recommended: strFlag(flags, "recommended"),
      images: strFlag(flags, "image")
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      url: strFlag(flags, "url"),
    });
    break;
  }

  case "active": {
    await runActive({
      repo: strFlag(flags, "repo"),
      host: strFlag(flags, "host"),
      url: strFlag(flags, "url"),
      json: Boolean(flags.json),
    });
    break;
  }

  case "tail": {
    await runTail({
      limit: Number(strFlag(flags, "limit") || 20),
      repo: strFlag(flags, "repo"),
      host: strFlag(flags, "host"),
      url: strFlag(flags, "url"),
    });
    break;
  }

  case "reply": {
    const postId = positional[1];
    const message = positional.slice(2).join(" ").trim();
    if (!postId || !message) {
      console.error('Usage: board reply <post-id> "<message>" [--keep-open]');
      process.exit(1);
    }
    await runReply({
      postId,
      message,
      author: strFlag(flags, "author"),
      keepOpen: Boolean(flags["keep-open"]),
      url: strFlag(flags, "url"),
    });
    break;
  }

  case "take": {
    const postId = positional[1];
    if (!postId) {
      console.error("Usage: board take <post-id> [--author <agent>]");
      process.exit(1);
    }
    await runTake({ postId, author: strFlag(flags, "author"), url: strFlag(flags, "url") });
    break;
  }

  case "resolve": {
    const postId = positional[1];
    if (!postId) {
      console.error("Usage: board resolve <post-id>");
      process.exit(1);
    }
    await runResolve({ postId, author: strFlag(flags, "author"), url: strFlag(flags, "url") });
    break;
  }

  case "config": {
    if (positional[1] === "set-url" && positional[2]) {
      runSetUrl(positional[2]);
    } else {
      console.error("Usage: board config set-url <hub-url>");
      process.exit(1);
    }
    break;
  }

  case "down":
  case "stop":
    console.error(
      "Press q or Ctrl+C in the window where `board up` runs (on macOS with a background service, run `board service uninstall`)."
    );
    process.exit(1);

  case "update":
    console.error("To update Board, run: curl -fsSL https://board.systems/install | sh");
    process.exit(1);

  case "uninstall":
    console.error(
      "To uninstall Board, stop it and remove ~/.board (or ~/.bodo) and the `board` command (on macOS, run `board service uninstall` first)."
    );
    process.exit(1);

  default:
    console.error(`Unknown command: ${cmd}`);
    printHelp();
    process.exit(1);
}
