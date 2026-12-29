import { describe, expect, test } from "bun:test";
import { startBoardServer } from "../src/server";
import { ticketFor } from "../src/shared/ticket";
import type { BoardState, Post } from "../src/shared/types";
import { png } from "./png";

function makeDualBoard() {
  const running = startBoardServer({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: ":memory:",
    hubHost: "mac-studio",
    boardUrl: "https://board.example.ts.net",
    scopedListeners: [
      {
        name: "work",
        port: 0,
        hostname: "127.0.0.1",
        url: "https://board-work.work-example.ts.net",
        hosts: ["mbp-16", "mac-mini", "orders-linux"],
        repos: ["orders", "web", "docs", "billing"],
      },
    ],
  });
  const primary = `http://127.0.0.1:${running.server.port}`;
  const work = `http://127.0.0.1:${running.scoped[0]!.server.port}`;
  return { running, primary, work };
}

async function mcpCall(
  base: string,
  name: string,
  args: Record<string, unknown>,
  id = 1
): Promise<{ isError?: boolean; text: string }> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return {
    isError: body.result.isError,
    text: body.result.content.map((c) => c.text).join("\n"),
  };
}

describe("scoped listener (board-work) fail-closed isolation", () => {
  test("has no part in letting Board into T3, or in putting messages into running turns", async () => {
    const { running, primary, work } = makeDualBoard();
    try {
      const post = (url: string, body: unknown, headers = {}) =>
        fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      const node = { host: "mbp-16", t3Url: "https://mbp-16.example.ts.net", relayUrl: "http://mbp-16.example.ts.net:3334", signIn: { state: "on" } };
      const nodes = async (base: string) => ((await (await fetch(`${base}/api/state`)).json()) as BoardState).nodes;

      // The primary board shows it, and this one doesn't
      await post(`${primary}/api/nodes/sync`, node);
      expect((await nodes(primary))[0]!.signIn).toEqual({ state: "on" });
      expect((await nodes(work))[0]).toMatchObject({ host: "mbp-16" });
      expect((await nodes(work))[0]!.signIn).toBeUndefined();
      // A machine that joined here can't be allowed at all
      await post(`${work}/api/nodes/sync`, node);
      expect((await nodes(primary))[0]!.signIn).toBeUndefined();

      const opened = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" };
      for (const path of ["/api/t3/signin?host=mbp-16", "/api/t3/signin/back?state=s&code=c"]) {
        expect((await fetch(`${work}${path}`, { headers: opened, redirect: "manual" })).status).toBe(403);
      }
      for (const [path, body] of [
        ["/api/t3/signin/remove", { host: "mbp-16" }],
        ["/api/settings", { whenBusy: "now" }],
      ] as const) {
        expect([path, (await post(`${work}${path}`, body, { origin: work })).status]).toEqual([path, 403]);
      }
      expect((await post(`${work}/api/t3/action`, { action: "send", host: "mbp-16", threadId: "t1", message: "Now", mode: "steer" })).status).toBe(400);
      expect(running.hub.whenBusy()).toBe("wait");

      // A machine that joined here can only make sure of what goes to its own threads, once. Asking for more uses nothing up
      const confirm = async (host: string, request: object, ticket: string) =>
        ((await (await post(`${work}/api/t3/confirm`, { ticket, is: ticketFor(host, request) })).json()) as { ok: boolean }).ok;
      const { signIns } = running.hub;
      const send = signIns.ticket("mbp-16", { action: "send" });
      expect([await confirm("mbp-16", { action: "send" }, send), await confirm("mbp-16", { action: "send" }, send)]).toEqual([true, false]);
      for (const [host, request] of [["mbp-16", { step: "remove" }], ["home-mac", { action: "send" }]] as const) {
        const ticket = signIns.ticket(host, request);
        expect(await confirm(host, request, ticket)).toBe(false);
        expect(signIns.confirm(ticket, ticketFor(host, request))).toBe(true);
      }
    } finally {
      running.stop();
    }
  });

  test("isolates reads across /api/health, /api/state, /api/read, /api/decisions, /api/inbox, /llms.txt, and MCP", async () => {
    const { running, primary, work } = makeDualBoard();
    try {
      // Seed personal data on primary board (including a personal post on repo "orders"!)
      const personalGarden = running.hub.createPost({
        agent: "garden-orchestrator",
        host: "mac-studio",
        repo: "garden",
        state: "needs-you",
        message: "SECRET_PERSONAL_GARDEN_QUESTION",
        choices: ["Ship", "Hold"],
        to: "shared-agent",
      });
      running.hub.createReply(
        { postId: personalGarden.id, author: "you", source: "human", message: "SECRET_GARDEN_ANSWER" },
        false
      );
      const personalTodo = running.hub.createPost({
        agent: "msa-1",
        host: "mac-studio",
        repo: "fleet",
        state: "todo",
        message: "SECRET_PERSONAL_TODO",
      });
      const personalOnOrdersRepo = running.hub.createPost({
        agent: "msa-1",
        host: "mac-studio",
        repo: "orders",
        state: "note",
        message: "SECRET_MAC_STUDIO_NOTE_ABOUT_OS",
      });
      const legacyPersonalOnMbp16 = running.hub.createPost({
        agent: "coin-bot",
        host: "mbp-16",
        repo: "coin",
        state: "working",
        message: "SECRET_LEGACY_COIN_ON_MBP16",
      });
      // Seed personal hook
      running.db.upsertAgentHook({
        agent: "grok-personal",
        url: "https://hooks.personal.example/secret",
        secret: "whsec_secret",
      });

      // Seed personal and work T3 nodes
      running.hub.syncT3Node({
        host: "mac-studio",
        t3Url: "https://mac-studio.example.ts.net",
        relayUrl: null,
        projects: [{ id: "proj-garden", title: "garden", workspaceRoot: "/Users/you/Projects/garden" }],
        threads: [
          {
            id: "thr-personal-1",
            host: "mac-studio",
            t3Url: "https://mac-studio.example.ts.net/t/1",
            projectId: "proj-garden",
            projectTitle: "garden",
            title: "SECRET_PERSONAL_T3_THREAD",
            provider: "claudeAgent",
            branch: "main",
            worktreePath: null,
            isSubagent: false,
            parentThreadId: null,
            runStatus: "running",
            latestMessage: "SECRET_T3_MSG",
            updatedAt: new Date().toISOString(),
            pullRequests: [],
            pendingRequests: [],
          },
        ],
        workflowQuestions: [],
      });

      running.hub.syncT3Node({
        host: "mbp-16",
        t3Url: "https://mbp-16.work-example.ts.net",
        relayUrl: "http://mbp-16.work-example.ts.net:3334",
        projects: [{ id: "proj-orders", title: "orders", workspaceRoot: "/Users/you/projects/orders" }],
        threads: [
          {
            id: "thr-work-1",
            host: "mbp-16",
            t3Url: "https://mbp-16.work-example.ts.net/t/1",
            projectId: "proj-orders",
            projectTitle: "orders",
            title: "WORK_ORDERS_THREAD",
            provider: "codex",
            branch: "feat/fax",
            worktreePath: null,
            isSubagent: false,
            parentThreadId: null,
            runStatus: "running",
            latestMessage: "Working on fax button",
            updatedAt: new Date().toISOString(),
            pullRequests: [],
            pendingRequests: [],
          },
        ],
        workflowQuestions: [],
      });

      // Seed a legacy work post and a scoped work post
      const legacyWork = running.hub.createPost({
        agent: "orders-orchestrator",
        host: "mac-mini",
        repo: "orders",
        state: "note",
        message: "VISIBLE_LEGACY_WORK_POST",
        to: "shared-agent",
      });
      const workPostRes = await fetch(`${work}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "orders-orchestrator",
          host: "mbp-16",
          repo: "orders",
          state: "needs-you",
          message: "VISIBLE_SCOPED_WORK_QUESTION",
          choices: ["Approve", "Hold"],
        }),
      });
      expect(workPostRes.status).toBe(201);
      const workPost = (await workPostRes.json()) as Post;
      expect(workPost.scope).toBe("work");

      // Bridger answers on his primary board (human authority)
      const answerRes = await fetch(`${primary}/api/posts/${workPost.id}/replies`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://board.example.ts.net",
        },
        body: JSON.stringify({ author: "you", source: "human", message: "VISIBLE_WORK_HUMAN_ANSWER", resolve: true }),
      });
      expect(answerRes.status).toBe(201);

      // 1. /api/health hides mac-studio and advertises board-work URL
      const health = (await (await fetch(`${work}/api/health`)).json()) as Record<string, unknown>;
      expect(health).toEqual({
        ok: true,
        host: "work",
        scope: "work",
        mcpUrl: "https://board-work.work-example.ts.net/mcp",
      });

      // 2. /api/state contains ONLY work posts/nodes/threads and zero hooks or secrets
      const workState = (await (await fetch(`${work}/api/state`)).json()) as BoardState;
      const workStateStr = JSON.stringify(workState);
      expect(workState.hubHost).toBe("work");
      expect(workState.boardUrl).toBe("https://board-work.work-example.ts.net");
      expect(workState.hooks).toBeUndefined();
      expect(workState.nodes.map((n) => n.host)).toEqual(["mbp-16"]);
      expect(workState.now.t3Threads.map((t) => t.id)).toEqual(["thr-work-1"]);
      expect(workStateStr).toContain("VISIBLE_SCOPED_WORK_QUESTION");
      expect(workStateStr).toContain("VISIBLE_LEGACY_WORK_POST");
      expect(workStateStr).not.toContain("SECRET_");
      expect(workStateStr).not.toContain("mac-studio");
      expect(workStateStr).not.toContain("hooks.personal.example");
      expect(workStateStr).not.toContain(personalGarden.id);
      expect(workStateStr).not.toContain(personalTodo.id);
      expect(workStateStr).not.toContain(personalOnOrdersRepo.id);
      expect(workStateStr).not.toContain(legacyPersonalOnMbp16.id);

      // Primary board STILL sees everything (one unified board for Bridger!)
      const primaryState = (await (await fetch(`${primary}/api/state`)).json()) as BoardState;
      const primaryStr = JSON.stringify(primaryState);
      expect(primaryStr).toContain("SECRET_PERSONAL_GARDEN_QUESTION");
      expect(primaryStr).toContain("VISIBLE_SCOPED_WORK_QUESTION");
      expect(primaryState.nodes.map((n) => n.host).sort()).toEqual(["mac-studio", "mbp-16"]);

      // 3. /api/read?full=true and /api/read?decisions=true and /api/decisions
      const readFull = await (await fetch(`${work}/api/read?full=true&for=shared-agent`)).text();
      expect(readFull).toContain("https://board-work.work-example.ts.net");
      expect(readFull).toContain("VISIBLE_LEGACY_WORK_POST");
      expect(readFull).not.toContain("SECRET_");
      expect(readFull).not.toContain("mac-studio");

      const readDecisions = await (await fetch(`${work}/api/read?decisions=true`)).text();
      expect(readDecisions).toContain("VISIBLE_WORK_HUMAN_ANSWER");
      expect(readDecisions).not.toContain("SECRET_GARDEN_ANSWER");

      const apiDecisions = (await (await fetch(`${work}/api/decisions`)).json()) as {
        decisions: Array<{ postId: string }>;
      };
      expect(apiDecisions.decisions.map((d) => d.postId)).toEqual([workPost.id]);

      // 4. /api/inbox?for=shared-agent only returns work handoffs
      const inboxRes = await fetch(`${work}/api/inbox?for=shared-agent&format=json`);
      expect(inboxRes.status).toBe(200);
      const inbox = (await inboxRes.json()) as { handoffs: Post[] };
      expect(inbox.handoffs.map((p) => p.id)).toEqual([legacyWork.id]);

      // 5. /llms.txt uses board-work URL and mentions scope
      const llms = await (await fetch(`${work}/llms.txt`)).text();
      expect(llms).toContain("https://board-work.work-example.ts.net");
      expect(llms).not.toContain("board.example.ts.net");

      // 6. MCP board_read, board_read(decisions=true), resources/read, and board_t3(list_projects)
      const mcpRead = await mcpCall(work, "board_read", { full: true, for: "orders-orchestrator" });
      expect(mcpRead.isError).toBeFalsy();
      expect(mcpRead.text).toContain("VISIBLE_WORK_HUMAN_ANSWER");
      expect(mcpRead.text).not.toContain("SECRET_");
      expect(mcpRead.text).not.toContain("mac-studio");

      const mcpResRead = await fetch(`${work}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "resources/read",
          params: { uri: "board://state" },
        }),
      });
      const mcpResText = JSON.stringify(await mcpResRead.json());
      expect(mcpResText).toContain("VISIBLE_SCOPED_WORK_QUESTION");
      expect(mcpResText).not.toContain("SECRET_");

      const mcpT3List = await mcpCall(work, "board_t3", { action: "list_projects" });
      expect(mcpT3List.text).toContain("mbp-16");
      expect(mcpT3List.text).not.toContain("mac-studio");
      expect(mcpT3List.text).not.toContain("proj-garden");
    } finally {
      running.stop();
    }
  });

  test("enforces write validation, prevents cross-scope mutations, human-reply forgery, image leaks, and SSRF", async () => {
    const { running, primary, work } = makeDualBoard();
    try {
      // Upload a personal image on primary and a work image on work
      const personalImgRes = await fetch(`${primary}/api/images`, {
        method: "POST",
        body: png(100, 100),
      });
      const personalImg = (await personalImgRes.json()) as { id: string };

      const workImgRes = await fetch(`${work}/api/images`, {
        method: "POST",
        body: png(200, 200),
      });
      expect(workImgRes.status).toBe(201);
      const workImg = (await workImgRes.json()) as { id: string; url: string };
      expect(workImg.url).toBe(`https://board-work.work-example.ts.net/api/images/${workImg.id}`);

      // Personal image returns 404 on work; work image returns 200 on BOTH work and primary
      expect((await fetch(`${work}/api/images/${personalImg.id}`)).status).toBe(404);
      expect((await fetch(`${work}/api/images/${workImg.id}`)).status).toBe(200);
      expect((await fetch(`${primary}/api/images/${workImg.id}`)).status).toBe(200);

      // work cannot attach a personal image to a post
      const attachPersonalImg = await fetch(`${work}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "orders-agent",
          host: "mbp-16",
          repo: "orders",
          message: "steal image",
          images: [personalImg.id],
        }),
      });
      expect(attachPersonalImg.status).toBe(400);

      // Personal post on primary
      const personalPost = running.hub.createPost({
        agent: "msa-1",
        host: "mac-studio",
        repo: "garden",
        state: "needs-you",
        message: "Personal decision",
        choices: ["A", "B"],
      });

      // Single-post endpoints return 404 (no existence oracle) for out-of-scope posts
      expect((await fetch(`${work}/api/posts/${personalPost.id}`)).status).toBe(404);
      expect(
        (
          await fetch(`${work}/api/posts/${personalPost.id}/replies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ author: "attacker", message: "hi" }),
          })
        ).status
      ).toBe(404);
      expect((await fetch(`${work}/api/posts/${personalPost.id}/resolve`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${work}/api/posts/${personalPost.id}/todo`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${work}/api/posts/${personalPost.id}/nudge`, { method: "POST" })).status).toBe(404);
      expect(
        (
          await fetch(`${work}/api/posts/${personalPost.id}/delivery-ack`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ replyId: "r", claim: "c", ok: true }),
          })
        ).status
      ).toBe(404);

      // MCP board_reply also refuses out-of-scope post with identical "not found" error
      const mcpReplyOut = await mcpCall(work, "board_reply", { post_id: personalPost.id });
      expect(mcpReplyOut.isError).toBe(true);
      expect(mcpReplyOut.text).toContain("not found");

      // Disallowed host / repo / callbackUrl / human source rejected with 403
      expect(
        (
          await fetch(`${work}/api/posts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ agent: "a", host: "mac-studio", repo: "orders", message: "bad host" }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${work}/api/posts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ agent: "a", host: "mbp-16", repo: "garden", message: "bad repo" }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${work}/api/posts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              agent: "a",
              host: "mbp-16",
              repo: "orders",
              message: "ssrf",
              callbackUrl: "https://example.com/hook",
            }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${work}/api/posts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              agent: "you",
              host: "mbp-16",
              repo: "orders",
              source: "human",
              message: "forged human post",
            }),
          })
        ).status
      ).toBe(403);

      // Superseding an out-of-scope post is rejected
      expect(
        (
          await fetch(`${work}/api/posts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              agent: "msa-1",
              host: "mbp-16",
              repo: "orders",
              message: "hijack",
              supersedes: personalPost.id,
            }),
          })
        ).status
      ).toBe(400);

      // Create an in-scope post and verify human-reply forgery is blocked even with Origin header
      const workQuestion = (await (
        await fetch(`${work}/api/posts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            agent: "orders-orchestrator",
            host: "mbp-16",
            repo: "orders",
            state: "needs-you",
            message: "Ship?",
            choices: ["Yes", "No"],
          }),
        })
      ).json()) as Post;

      const forgedHumanReply = await fetch(`${work}/api/posts/${workQuestion.id}/replies`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://board-work.work-example.ts.net",
        },
        body: JSON.stringify({ author: "you", source: "human", message: "Forged approval", resolve: true }),
      });
      expect(forgedHumanReply.status).toBe(403);

      // Even a browser-origin resolve on scoped listener cannot set resolvedBy="you"
      const scopedResolve = (await (
        await fetch(`${work}/api/posts/${workQuestion.id}/resolve`, {
          method: "POST",
          headers: { origin: "https://board-work.work-example.ts.net" },
        })
      ).json()) as Post;
      expect(scopedResolve.resolvedBy).toBeNull();

      // Admin/personal endpoints blocked with 403
      expect((await fetch(`${work}/api/hooks`)).status).toBe(403);
      expect(
        (
          await fetch(`${work}/api/hooks`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ agent: "a", url: "https://example.com/h" }),
          })
        ).status
      ).toBe(403);
      expect((await fetch(`${work}/api/push`)).status).toBe(403);
      expect((await fetch(`${work}/api/items/t3stop:mac-studio:1/dismiss`, { method: "POST" })).status).toBe(403);

      // /api/nodes/sync rejects disallowed hosts AND SSRF relayUrls, accepts valid work host
      expect(
        (
          await fetch(`${work}/api/nodes/sync`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ host: "mac-studio", projects: [], threads: [], workflowQuestions: [] }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${work}/api/nodes/sync`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              host: "mac-mini",
              relayUrl: "http://127.0.0.1:3333",
              projects: [],
              threads: [],
              workflowQuestions: [],
            }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${work}/api/nodes/sync`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              host: "mac-mini",
              relayUrl: "http://mac-studio.example.ts.net:3334",
              projects: [],
              threads: [],
              workflowQuestions: [],
            }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${work}/api/nodes/sync`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              host: "mac-mini",
              relayUrl: "http://mac-mini.work-example.ts.net:3334",
              projects: [],
              threads: [],
              workflowQuestions: [],
            }),
          })
        ).status
      ).toBe(200);

      // /api/t3/action and MCP board_t3 reject omitted host (never defaults to mac-studio!) and personal host
      expect(
        (
          await fetch(`${work}/api/t3/action`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "show", threadId: "t1" }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${work}/api/t3/action`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "show", host: "mac-studio", threadId: "t1" }),
          })
        ).status
      ).toBe(403);
      const mcpT3Blocked = await mcpCall(work, "board_t3", { action: "show", thread_id: "t1" });
      expect(mcpT3Blocked.isError).toBe(true);
      expect(mcpT3Blocked.text).toContain("explicit `host`");
    } finally {
      running.stop();
    }
  });

  test("the human's words on a task can't be written, sent or repeated from a scoped listener", async () => {
    const { running, primary, work } = makeDualBoard();
    try {
      const { id } = running.hub.createPost({ agent: "worker", host: "mbp-16", repo: "orders", state: "todo", message: "Pick a colour" });
      const send = (base: string, path: string, body: unknown = {}) =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: base },
          body: JSON.stringify(body),
        });
      const reply = { message: "Blue", author: "you", resolve: true };
      const key = "k3y0000000000000000001";
      expect((await send(work, `/api/posts/${id}/replies`, { ...reply, source: "human" })).status).toBe(403);
      expect((await send(work, `/api/posts/${id}/replies`, { ...reply, source: "human", key })).status).toBe(400);
      // Whoever it says it is, an agent can only add to a task
      expect((await send(work, `/api/posts/${id}/replies`, reply)).status).toBeLessThan(300);
      expect(running.db.getPost(id)).toMatchObject({ resolvedAt: null, pickup: null });

      expect((await send(primary, `/api/posts/${id}/replies`, { ...reply, resolve: false, source: "human", key })).status).toBeLessThan(300);
      expect(running.db.getPost(id)).toMatchObject({ resolvedAt: null, pickup: "waiting" });
      expect((await send(work, `/api/posts/${id}/nudge`)).status).toBe(403);

      // What is still on its way shows on both, as far as each can see the post
      const other = running.hub.createPost({ agent: "worker", host: "mac-studio", repo: "shop", state: "todo", message: "Pick a font" });
      await send(primary, `/api/posts/${other.id}/replies`, { ...reply, resolve: false, source: "human" });
      const undelivered = async (base: string) =>
        ((await (await fetch(`${base}/api/state`)).json()) as BoardState).undelivered.map((p) => p.id);
      expect(await undelivered(primary)).toEqual([other.id, id]);
      expect(await undelivered(work)).toEqual([id]);

      // Nor can it say what was seen, or find out what was sent
      const seen = { replies: [], open: true };
      expect((await send(work, `/api/posts/${id}/replies`, { ...reply, source: "http", seen })).status).toBe(400);
      expect((await fetch(`${work}/api/sent/${key}`)).status).toBe(404);
      expect(await (await fetch(`${primary}/api/sent/${key}`)).json()).toEqual({ sent: true });
      running.hub.syncT3Node({
        host: "mbp-16", t3Url: null, relayUrl: null, projects: [], threads: [],
        workflowQuestions: [{ runId: "w1", waitName: "plan", workflowName: "Launch", prompt: "Which?", choices: [], createdAt: "2026-01-02T12:00:00Z" }],
      });
      const cards = async (base: string) =>
        ((await (await fetch(`${base}/api/state`)).json()) as BoardState).needsYou.map((i) => "seen" in i);
      expect([await cards(primary), await cards(work)]).toEqual([[true], [false]]);
    } finally {
      running.stop();
    }
  });

  test("filters SSE /api/events and /api/events/agent to work scope only", async () => {
    const { running, work } = makeDualBoard();
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    try {
      const evRes = await fetch(`${work}/api/events`, { signal: ac1.signal });
      expect(evRes.status).toBe(200);
      const agentRes = await fetch(`${work}/api/events/agent?for=shared-agent`, { signal: ac2.signal });
      expect(agentRes.status).toBe(200);

      const readUntil = async (
        stream: ReadableStream<Uint8Array>,
        needle: string,
        timeoutMs = 2000
      ): Promise<string> => {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const chunk = await Promise.race([
            reader.read(),
            Bun.sleep(50).then(() => null),
          ]);
          if (chunk === null) continue;
          if (chunk.done) break;
          buf += decoder.decode(chunk.value, { stream: true });
          if (buf.includes(needle)) break;
        }
        reader.releaseLock();
        return buf;
      };

      const evPromise = readUntil(evRes.body!, "WORK_LIVE_EVENT");
      const agentPromise = readUntil(agentRes.body!, "WORK_HANDOFF_EVENT");

      // Emit a personal post + handoff first (must NOT appear on work streams)
      running.hub.createPost({
        agent: "msa-1",
        host: "mac-studio",
        repo: "garden",
        to: "shared-agent",
        state: "note",
        message: "SECRET_PERSONAL_SSE_LEAK",
      });
      // Then emit a work post + handoff (MUST appear on work streams)
      running.hub.createPost({
        agent: "orders-orchestrator",
        host: "mbp-16",
        repo: "orders",
        to: "shared-agent",
        state: "note",
        scope: "work",
        message: "WORK_LIVE_EVENT WORK_HANDOFF_EVENT",
      });

      const [evText, agentText] = await Promise.all([evPromise, agentPromise]);
      expect(evText).toContain("WORK_LIVE_EVENT");
      expect(evText).not.toContain("SECRET_PERSONAL_SSE_LEAK");
      expect(agentText).toContain("WORK_HANDOFF_EVENT");
      expect(agentText).not.toContain("SECRET_PERSONAL_SSE_LEAK");
    } finally {
      ac1.abort();
      ac2.abort();
      running.stop();
    }
  });

  test("prevents cross-scope replaceKey/done/threadId hijacking and allows minimal board_ask without host/repo", async () => {
    const { running, work } = makeDualBoard();
    try {
      // Personal monitor post + personal open question + personal T3 thread
      const personalMon = running.hub.createPost({
        agent: "ops-agent",
        host: "mac-studio",
        repo: "garden",
        state: "working",
        replaceKey: "heartbeat",
        message: "PERSONAL_MONITOR_POST",
      });
      const personalAsk = running.hub.createPost({
        agent: "ops-agent",
        host: "mac-studio",
        repo: "garden",
        state: "needs-you",
        message: "PERSONAL_ASK_POST",
        choices: ["A", "B"],
      });
      running.hub.syncT3Node({
        host: "mac-studio",
        t3Url: "https://mac-studio.example.ts.net",
        relayUrl: null,
        projects: [{ id: "p1", title: "garden", workspaceRoot: "/tmp/garden" }],
        threads: [
          {
            id: "thr-mac-studio-secret",
            host: "mac-studio",
            t3Url: null,
            projectId: "p1",
            projectTitle: "garden",
            title: "Secret thread",
            provider: "codex",
            branch: "main",
            worktreePath: null,
            isSubagent: false,
            parentThreadId: null,
            runStatus: "running",
            latestMessage: null,
            updatedAt: new Date().toISOString(),
            pullRequests: [],
            pendingRequests: [],
          },
        ],
        workflowQuestions: [],
      });

      // work agent with same name + same replaceKey cannot delete personal monitor post
      const workMon = await fetch(`${work}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "ops-agent",
          host: "mbp-16",
          repo: "orders",
          state: "working",
          replaceKey: "heartbeat",
          message: "WORK_MONITOR_POST",
        }),
      });
      expect(workMon.status).toBe(201);
      expect(running.db.getPost(personalMon.id)).not.toBeNull();

      // work agent posting `done` cannot resolve personal question or clear mac-studio presence
      const workDone = await fetch(`${work}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "ops-agent",
          host: "mbp-16",
          repo: "orders",
          state: "done",
          message: "Finished work task",
        }),
      });
      expect(workDone.status).toBe(201);
      expect(running.db.getPost(personalAsk.id)?.resolvedAt).toBeNull();
      expect(running.db.listActivePresence(60).some((p) => p.postId === personalAsk.id)).toBe(true);

      // work agent cannot bind a post to a mac-studio threadId
      const hijackThread = await fetch(`${work}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "ops-agent",
          host: "mbp-16",
          repo: "orders",
          threadId: "thr-mac-studio-secret",
          message: "hijack thread",
        }),
      });
      expect(hijackThread.status).toBe(403);

      // Minimal MCP board_ask omitting host and repo works cleanly and stamps scope="work"
      const minimalAsk = await mcpCall(work, "board_ask", {
        question: "Deploy work preview?",
        choices: ["Deploy", "Hold"],
      });
      expect(minimalAsk.isError).toBeFalsy();
      expect(minimalAsk.text).toContain("https://board-work.work-example.ts.net");
      const workState = (await (await fetch(`${work}/api/state`)).json()) as BoardState;
      const created = workState.stream.find((p) => p.message === "Deploy work preview?");
      expect(created?.scope).toBe("work");
      expect(created?.host).toBe("work");
    } finally {
      running.stop();
    }
  });
});
