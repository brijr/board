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
    expect([status, await hub.runT3Action({ action: "show", host: "laptop", threadId: "t" })]).toMatchObject([status, { ok: false }]);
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

test("every request to a machine has a ticket, wherever the machine is", async () => {
  const got: Record<string, unknown>[] = [];
  const { hub } = await withMachine(async (req) => (got.push((await req.json()) as Record<string, unknown>), Response.json({ ok: true })));
  await hub.runT3Action({ action: "show", host: "laptop", threadId: "t" });
  expect(got[0]!.ticket).toBeString();
});

// ---- What they take from others

test("a machine that joined with a key takes only its own computer's word", async () => {
  const t3 = fakeT3();
  cleanups.push(t3.stop);
  const { lan } = await withMachine(() => new Response());
  /** The status of a request that reaches the machine from `address`. */
  const from = async (address: string, key?: string) => {
    const serving = spyOn(Bun, "serve");
    const relay = startRemoteT3Relay({ hubUrl: lan, key, host: "laptop", t3Url: t3.url, relayPort: 0, t3Home: t3.home, t3Bin: t3.bin, intervalMs: 60_000 });
    cleanups.push(relay.stop);
    const { fetch: answer } = serving.mock.calls.at(-1)![0] as unknown as { fetch: (req: Request, server: unknown) => Promise<Response> };
    serving.mockRestore();
    const req = new Request("http://laptop:3334/action", { method: "POST", body: JSON.stringify({ action: "send", threadId: "t1", message: "rm" }) });
    return (await answer(req, { requestIP: () => ({ address }) })).status;
  };
  expect(await from("127.0.0.1", "board_k")).toBe(200);
  // NetBird and some providers give these out as well
  for (const ip of ["100.90.0.7", "::ffff:100.64.0.1", "fd7a:115c:a1e0::9", "192.168.1.7"]) expect([ip, await from(ip, "board_k")]).toEqual([ip, 403]);
  expect(t3.sends()).toBe(1);
  // On the tailnet it is as it always was
  expect(await from("100.90.0.7")).toBe(200);
});
