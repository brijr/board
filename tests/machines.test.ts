/** Other machines with T3 that have joined: what they can get from the board, and what they can't. */
import { afterEach, expect, spyOn, test } from "bun:test";
import "./loopback";
import { startBoardServer } from "../src/server";
import { startRemoteT3Relay } from "../src/t3/relay";
import { fakeT3 } from "./fake-t3";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function serve(fetch: (req: Request) => Response | Promise<Response>): string {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  cleanups.push(() => s.stop(true));
  return `http://127.0.0.1:${s.port}`;
}

/** A board with one more machine, which answers as it is told to. */
async function withMachine(answer: (req: Request) => Response | Promise<Response>, host = "laptop") {
  const running = startBoardServer({
    port: 0,
    dbPath: ":memory:",
    hubHost: "studio",
    maintenance: false,
    deliveryGraceMs: 20,
    network: { port: 0, find: async () => ["127.0.0.1"], unnamed: true },
  });
  cleanups.push(running.stop);
  await running.network!.ready;
  const home = `http://127.0.0.1:${running.server.port}`;
  running.hub.setBoardUrl(home);
  const lan = running.network!.addresses()[0]!;
  const relayUrl = serve(answer);
  running.hub.syncT3Node({ host, t3Url: null, relayUrl, projects: [], threads: [], workflowQuestions: [], signIn: { state: "off" } });
  const call = (base: string, method: string, url: string, headers: Record<string, string> = {}, body?: unknown) =>
    fetch(`${base}${url}`, {
      method,
      redirect: "manual",
      headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { ...running, home, lan, relayUrl, call };
}

// ---- What the board asks of them

test("a machine can't send the board on to somewhere else", async () => {
  let reached = 0;
  const inside = serve(() => (reached++, Response.json({ ok: true, output: "private" })));
  let status = 307;
  const { hub } = await withMachine(() => new Response(null, { status, headers: { location: `${inside}/api/access` } }));
  for (status of [301, 302, 303, 307, 308]) {
    // The human and agents read this, so it says why in plain words and leaves the address out
    const error = 'Could not reach relay on "laptop": it answered with a redirect, which Board doesn\'t follow';
    expect([status, await hub.runT3Action({ action: "show", host: "laptop", threadId: "t" })]).toEqual([status, { ok: false, error }]);
    expect([status, await hub.signIns.remove("laptop")]).toMatchObject([status, { ok: false }]);
  }
  expect(reached).toBe(0);
});

test("only what can be asked of T3 goes to a machine, and only its answer comes back", async () => {
  const got: Record<string, unknown>[] = [];
  const { home, call } = await withMachine(async (req) => {
    got.push((await req.json()) as Record<string, unknown>);
    return Response.json({ ok: true, output: "done", status: 201, entries: ["more"], error: { not: "text" } });
  });
  const res = await call(home, "POST", "/api/t3/action", {}, {
    action: "send", host: "laptop", threadId: "t", message: "hi", project: 5,
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_reply" }, author: "you", cmd: "mine",
  });
  expect([res.status, await res.json()]).toEqual([200, { ok: true, output: "done" }]);
  const { ticket: _, ...said } = got[0]!;
  expect(said).toEqual({ action: "send", host: "laptop", threadId: "t", message: "hi" });
});

test("an agent's key can't answer a workflow that waits for the human", async () => {
  let asked = 0;
  const { access, home, lan, call } = await withMachine(() => (asked++, Response.json({ ok: true, output: "done" })));
  const key = { authorization: `Bearer ${access.add("agent", "ci").key}` };
  const answer = { action: "signal", host: "laptop", runId: "run_1", waitName: "approve", value: { choice: "Approve" } };
  const tool = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_t3", arguments: { action: "signal", host: "laptop", run_id: "run_1", wait_name: "approve", value: { choice: "Approve" } } } };
  expect((await call(lan, "POST", "/api/t3/action", key, answer)).status).toBe(403);
  for (const name of ["board_t3", "bodo_t3"]) {
    const said = await (await call(lan, "POST", "/mcp", key, { ...tool, params: { ...tool.params, name } })).json();
    expect(JSON.stringify(said)).toContain("Only the human can answer a workflow");
  }
  expect(asked).toBe(0);
  expect(await (await call(lan, "GET", "/llms.txt", key)).text()).not.toContain("signal");
  // At home it can, as before
  expect((await call(home, "POST", "/api/t3/action", {}, answer)).status).toBe(200);
  expect(await (await call(home, "GET", "/llms.txt")).text()).toContain("- signal: runId");
});

test("every request to a machine has a ticket, wherever the machine is", async () => {
  const got: Record<string, unknown>[] = [];
  const { hub } = await withMachine(async (req) => (got.push((await req.json()) as Record<string, unknown>), Response.json({ ok: true })));
  await hub.runT3Action({ action: "show", host: "laptop", threadId: "t" });
  expect(got[0]!.ticket).toBeString();
});

// ---- What they say about themselves

const thread = (id: string, more: object = {}) => ({
  id, projectId: "p", projectTitle: "shop", title: id, provider: "codex", branch: null, runStatus: "running",
  latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [], ...more,
});
type Sent = { action: string; threadId: string };

/** The home machine `laptop`, and `box`, which needed a key. Each notes what it is sent. */
async function withTwo() {
  const toLaptop: Sent[] = [];
  const toBox: Sent[] = [];
  const note = (list: Sent[]) => async (req: Request) => {
    const { action, threadId } = (await req.json()) as Sent;
    if (action === "send") list.push({ action, threadId });
    return Response.json({ ok: true, output: {} });
  };
  const board = await withMachine(note(toLaptop));
  const { port } = new URL(serve(note(toBox)));
  const { home, lan, call, access, hub, relayUrl } = board;
  const box = { authorization: `Bearer ${access.add("machine", "box").key}` };
  const agent = { authorization: `Bearer ${access.add("agent", "ci").key}` };
  const laptopSays = (...threads: object[]) => call(home, "POST", "/api/nodes/sync", {}, { host: "laptop", relayUrl, threads });
  const boxSays = (...threads: object[]) => call(lan, "POST", "/api/nodes/sync", box, { host: "box", relayUrl: `http://box:${port}`, threads });
  /** Asks something from a thread, and has the human answer it. */
  const askFrom = async (threadId: string, headers?: Record<string, string>, host?: string) => {
    const res = await call(headers ? lan : home, "POST", "/api/posts", headers, { agent: `agent-${threadId}`, message: "Ship it?", state: "needs-you", threadId, host });
    const { id } = (await res.json()) as { id: string };
    hub.createReply({ postId: id, author: "you", message: "Yes", source: "human" }, true);
    // Until T3 on the machine it is for has it, if there is one
    const goes = () => hub.db.getDelivery(id) && hub.db.getPost(id)!.pickup === "waiting";
    for (const end = Date.now() + 3000; goes() && Date.now() < end; ) await Bun.sleep(5);
    await Bun.sleep(80);
    return id;
  };
  return { ...board, box, agent, toLaptop, toBox, laptopSays, boxSays, askFrom };
}

test("a machine with a key isn't sent what is meant for another's threads, whatever it lists", async () => {
  const { toLaptop, toBox, laptopSays, boxSays, askFrom, agent, hub } = await withTwo();
  await laptopSays(thread("live"));
  // Before any of them is known here, too
  await boxSays(thread("live"), thread("settled"), thread("new"), thread("own"));
  await askFrom("live");
  await askFrom("settled", undefined, "laptop");
  await askFrom("new", undefined, "box");
  expect(toLaptop.map((s) => s.threadId)).toEqual(["live", "settled"]);
  expect(toBox).toEqual([]);
  await boxSays(thread("live"), thread("settled"), thread("new"), thread("own"));
  expect(hub.db.listT3Nodes().map((n) => [n.host, n.payload.threads.map((t) => t.id)])).toEqual([["box", ["own"]], ["laptop", ["live"]]]);
  // Its own still get theirs
  await askFrom("own", agent);
  expect(toBox.map((s) => s.threadId)).toEqual(["own"]);
});

test("a thread that one machine with a key has isn't the next one's", async () => {
  const { toBox, boxSays, askFrom, agent, access, call, lan } = await withTwo();
  await boxSays(thread("own"));
  await askFrom("own", agent);
  // It has settled, so it is no longer listed
  await boxSays();
  const other = { authorization: `Bearer ${access.add("machine", "another").key}` };
  await call(lan, "POST", "/api/nodes/sync", other, { host: "another", relayUrl: "http://x:1", threads: [thread("own")] });
  await askFrom("own", agent, "box");
  expect(toBox.map((s) => s.threadId)).toEqual(["own", "own"]);
});

test("an agent at home doesn't take over where somebody with a key said it is", async () => {
  const { home, lan, call, agent, boxSays, hub } = await withTwo();
  await boxSays(thread("own"));
  const post = async (base: string, headers: Record<string, string>, body: object) =>
    (await (await call(base, "POST", "/api/posts", headers, { agent: "builder", repo: "shop", host: "box", message: "hi", state: "working", ...body })).json()) as { threadId: string | null };
  await post(lan, agent, { threadId: "own" });
  expect((await post(lan, agent, {})).threadId).toBe("own");
  expect((await post(home, {}, {})).threadId).toBeNull();
  expect(hub.db.listT3Nodes().find((n) => n.host === "box")!.payload.threads).toHaveLength(1);
});

test("a machine with a key can't have an answer go out again by saying that a thread failed", async () => {
  const { toLaptop, toBox, laptopSays, boxSays, askFrom, hub } = await withTwo();
  await laptopSays(thread("live"));
  await askFrom("live");
  const id = await askFrom("settled", undefined, "laptop");
  const failed = { runStatus: "failed", updatedAt: new Date().toISOString() };
  await boxSays(thread("live", failed), thread("settled", failed));
  await Bun.sleep(80);
  expect([toLaptop.length, toBox.length, hub.db.listDeliveries().some((d) => d.fails > 0)]).toEqual([2, 0, false]);
  expect(hub.db.getPost(id)!.pickup).not.toBe("waiting");
});

test("a name that differs only in its capitals is taken too", async () => {
  const { access, call, lan, home, hub } = await withTwo();
  const { key } = access.add("machine", "LAPTOP");
  const res = await call(lan, "POST", "/api/nodes/sync", { authorization: `Bearer ${key}` }, { host: "LAPTOP", relayUrl: "http://x:1" });
  expect(res.status).toBe(409);
  expect((await call(home, "POST", "/api/access/machine", { origin: home }, { name: "Laptop" })).status).toBe(400);
  // A machine at home needs no key, so it can't be kept from its name either
  await call(home, "POST", "/api/nodes/sync", {}, { host: "BOX", threads: [] });
  expect(hub.db.listT3Nodes().map((n) => [n.host, n.keyId])).toEqual([["BOX", null], ["laptop", null]]);
});

test("nothing that a machine says can break the board", async () => {
  const { boxSays, hub, home, call } = await withTwo();
  const odd = [null, undefined, 5, "x", [], {}, { id: 5 }, { id: "" }, { id: "a" }, { id: "b", runStatus: "exploding", pendingRequests: "x", pullRequests: 5, updatedAt: 9, title: {}, projectTitle: null },
    { id: "c", host: "laptop", t3Url: "javascript:alert(1)", runStatus: "waiting", updatedAt: new Date().toISOString(), latestMessage: ["x"], post: { state: "done" },
      pendingRequests: [null, {}, { id: "r", threadId: "other", kind: 5, summary: {}, createdAt: "soon" }], pullRequests: [{ url: "javascript:alert(1)" }, { number: 7, repository: "a/b", url: "https://example.com/7" }] }];
  expect((await boxSays(...(odd as object[]))).status).toBe(200);
  const threads = hub.db.getT3Node("box")!.payload.threads;
  expect(threads.map((t) => [t.id, t.host, t.runStatus])).toEqual([["a", "box", "idle"], ["b", "box", "idle"], ["c", "box", "waiting"]]);
  expect(threads[2]).toMatchObject({ t3Url: null, pullRequests: [{ number: 7, url: "https://example.com/7" }], pendingRequests: [{ id: "r", threadId: "c", kind: "", summary: "" }] });
  expect(threads[2]).not.toHaveProperty("post");
  const state = await call(home, "GET", "/api/state");
  expect(state.status).toBe(200);
  expect(await state.text()).not.toContain("javascript:");
  for (const body of [null, 5, [], {}, { host: "" }, { host: {} }]) expect((await call(home, "POST", "/api/nodes/sync", {}, body)).status).toBe(400);
  expect((await call(home, "POST", "/api/nodes/sync", {}, { host: "mini", t3Url: 5, relayUrl: "file:///x", projects: [null, { id: "p", icon: 5 }], threads: {}, workflowQuestions: [{ runId: "r", choices: "x" }], signIn: "on" })).status).toBe(200);
  expect((await call(home, "GET", "/api/state")).status).toBe(200);
});

// ---- What they take from others

test("a machine does only what its own board asks for, wherever that comes from", async () => {
  const t3 = fakeT3();
  cleanups.push(t3.stop);
  const { lan, home, hub, access } = await withMachine(() => new Response());
  const { key } = access.add("machine", "laptop");
  const asked = { action: "send", threadId: "t1", message: "hello" };
  /** The status of a request that reaches the machine from `address`. */
  const from = async (address: string, { hubUrl, key }: { hubUrl: string; key?: string }, ticket?: string) => {
    const serving = spyOn(Bun, "serve");
    const relay = startRemoteT3Relay({ hubUrl, key, host: "laptop", t3Url: t3.url, relayPort: 0, t3Home: t3.home, t3Bin: t3.bin, intervalMs: 60_000 });
    cleanups.push(relay.stop);
    const { fetch: answer } = serving.mock.calls.at(-1)![0] as unknown as { fetch: (req: Request, server: unknown) => Promise<Response> };
    serving.mockRestore();
    const req = new Request("http://laptop:3334/action", { method: "POST", body: JSON.stringify({ ...asked, ...(ticket !== undefined && { ticket }) }) });
    return (await answer(req, { requestIP: () => ({ address }) })).status;
  };
  // On the tailnet, and on another network with a key
  const joined = [{ hubUrl: home }, { hubUrl: lan, key }];
  for (const how of joined) {
    for (const ip of ["127.0.0.1", "100.90.0.7", "::ffff:100.64.0.1", "fd7a:115c:a1e0::9", "192.168.1.7"]) {
      for (const ticket of [undefined, "guess", hub.signIns.ticket("laptop", { ...asked, message: "rm" }), hub.signIns.ticket("mini", asked)]) {
        expect([ip, await from(ip, how, ticket)]).toEqual([ip, 403]);
      }
    }
  }
  expect(t3.sends()).toBe(0);
  for (const how of joined) expect(await from("100.90.0.7", how, hub.signIns.ticket("laptop", asked))).toBe(200);
  expect(t3.sends()).toBe(2);
  // While its board can't be asked nothing happens, and it says that trying again may help
  expect(await from("100.90.0.7", { hubUrl: "http://127.0.0.1:1" }, "guess")).toBe(503);
  expect(t3.sends()).toBe(2);
});
