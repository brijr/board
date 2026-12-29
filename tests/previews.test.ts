import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { networkInterfaces } from "node:os";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { BoardDb } from "../src/server/db";
import { hasTooManyPasses } from "../src/server/images";
import { isNearby } from "../src/server/outside";
import { OwnNames } from "../src/server/own-names";
import { PeerLookup, peersIn } from "../src/server/peers";
import { askGitHub, plainLine, readGitHub, titleOf, wordsOf, type GetFrom, type PreviewOptions } from "../src/server/previews";
import { shrink } from "../src/server/shrink";
import { isPublic, isPublicHost } from "../src/shared/addresses";
import { gitHubLink } from "../src/shared/github";
import { mayOpen, mayOpenPicture } from "../src/shared/previews";
import type { BoardState, Post } from "../src/shared/types";
import { LinkCard, LinkLine } from "../src/web/components/LinkPreview";
import { linkWords } from "../src/web/linkWords";
import { cleanUp, start, tempDb } from "./agent-board";
import { blank, layered } from "./odd-pictures";
import { yourBrowser } from "./your-devices";

afterEach(() => {
  setSystemTime();
  cleanUp();
});

const PUBLIC = "93.184.215.14";
const OTHER = "151.101.1.69";

/** A made-up picture, each `shade` another one. */
async function picture(width: number, height: number, shade = 0): Promise<Uint8Array<ArrayBuffer>> {
  // One pixel as a BMP, made bigger
  const bmp = Buffer.alloc(58);
  bmp.write("BM");
  bmp.writeUInt32LE(58, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1, 18);
  bmp.writeInt32LE(1, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp[54] = shade;
  return new Uint8Array(await new Bun.Image(bmp).resize(width, height).png().bytes());
}

/** A page for reading, which the board may open. */
const page = (name: string) => `https://example.com/blog/${name}`;
const WORDS = "apple bread chair dance eagle field grape house island juice kitchen lemon market night ocean paper queen river stone table".split(" ");
/** Many of those. */
const pages = (count: number) => Array.from({ length: count }, (_, i) => page(`${WORDS[Math.floor(i / WORDS.length)]}-${WORDS[i % WORDS.length]}`));
/** What Board's own page sends along. */
const ON_PAGE = { "sec-fetch-site": "same-origin" };

const html = (head: string, headers = {}) => new Response(`<!doctype html><html><head>${head}</head><body></body></html>`, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });
const to = (location: string) => new Response(null, { status: 302, headers: { location } });

/** A board on an internet of these pages, that writes down what it asked for. */
function board(site: Record<string, (init: RequestInit) => Response | Promise<Response>> = {}, opts: PreviewOptions & { at?: Record<string, string[]>; board?: Parameters<typeof start>[0] } = {}) {
  const got: { url: string; addresses: string[]; init: RequestInit }[] = [];
  const get: GetFrom = async (url, addresses, init) => {
    got.push({ url, addresses, init });
    return (await site[url]?.(init)) ?? new Response("Not here", { status: 404 });
  };
  const { at = {}, board: options, ...rest } = opts;
  const b = start({
    ...options,
    previews: { get, gh: async () => null, addresses: async (url) => at[new URL(url).hostname] ?? [PUBLIC], networks: () => [], refreshMs: 3_600_000, ...rest },
  });
  const state = async () => (await b.http("GET", "/api/state", undefined, ON_PAGE)).json as BoardState;
  const say = async (actionUrl: string, extra: Record<string, unknown> = {}, base = b.base) =>
    (await b.http("POST", `${base}/api/posts`, { agent: "ada", host: "studio", repo: "shop", state: "done", message: "Out", actionUrl, ...extra })).json.id as string;
  const preview = async (url: string) => (await state()).previews?.[url];
  const asked = () => got.map((g) => g.url);
  const settled = () => b.hub.previews!.idle();
  return { ...b, got, asked, state, say, preview, settled };
}

/** What nobody caught while this ran. With any of that Board would be gone. */
async function uncaught(run: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const note = (err: unknown) => void seen.push(String(err));
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  process.on("unhandledRejection", note);
  try {
    await run();
    // Told once everything that is ready has had its turn
    for (let i = 0; i < 3; i++) await new Promise((next) => setImmediate(next));
  } finally {
    process.off("unhandledRejection", note);
    quiet.mockRestore();
  }
  return seen;
}

describe("which links the board opens", () => {
  test("only what plainly is a page for everybody", () => {
    for (const url of [
      "https://example.com/", "https://www.example.com", "https://shop.example.co.uk/", "https://example.com/en/", "https://spring-sale.example.com/",
      "https://www.example.com/blog/how-we-built-it", "https://docs.example.com/guide/v2/setting-the-table", "https://docs.example.com/en/routing", "https://example.com/docs/api/webhooks",
      "https://example.com/blog/2026/12/29/new-release", "https://example.com/changelog/1.4.0", "https://example.com/2026/12/a-quiet-year", "https://example.com/products/desk-lamp", "https://example.com/pricing",
      ...pages(100),
    ]) expect([url, mayOpen(url)]).toEqual([url, true]);
    for (const url of [
      "http://example.com/", "https://example.com:8443/", "https://me@example.com/", "https://me:pw@example.com/", "ftp://example.com/", "nonsense",
      // Has something to say to the site
      "https://example.com/?a=1", "https://example.com/?", "https://example.com/#top", "https://example.com/#", "https://example.com/blog/a%20b", "https://example.com/blog/x=1", "https://example.com/blog/@ada", "https://example.com/blog/a;b",
      // Nobody said that it is for reading
      "https://example.com/about-ada/plans", "https://example.com/dashboard", "https://app.example.com/", "https://my.example.com/", "https://links.example.com/",
      `https://example.com/blog/${"long-".repeat(40)}`, `https://example.com/blog${"/a-page".repeat(9)}`,
    ]) expect([url, mayOpen(url)]).toEqual([url, false]);
    // All of it counts, since its site gets to see all of it
    const long = "https://example.com/blog/how-we-made-the-home-page-twice-as-fast-for-everybody-in-our-shop";
    expect([long.length, mayOpen(long), mayOpen(`${long}s`), mayOpen(long.replace("//", "//www."))]).toEqual([90, true, false, false]);
  });

  test("not one that signs somebody in or out, or that works once", () => {
    const names = [
      "login", "sign-in", "sign_in", "Sign-Up", "logout", "signOut", "oauth", "auth", "invite", "invitations", "accept-the-team-invite", "accept", "join", "reset-password", "resetPassword", "RESETPassword", "reset",
      "verify-email", "confirmEmail", "confirm", "magic-link", "magicLink", "unsubscribe", "optOut", "approve", "approval", "activate", "redeem", "claim", "token", "session", "checkout", "delete", "revoke", "one-time-code", "setup", "payNow", "acceptAll",
    ];
    for (const name of names) {
      for (const url of [`https://example.com/${name}`, `https://example.com/${name}/483920`, `https://example.com/blog/${name}`, `https://example.com/docs/${name}/fox`, `https://${name.replace(/_|(?<=[a-z])(?=[A-Z])/g, "-")}.example.com/`]) {
        expect([url, mayOpen(url)]).toEqual([url, false]);
      }
    }
  });

  test("nothing that could be a code, in the page's name or the site's", () => {
    for (const name of [
      "k3v9q2", "483920", "8f14e45fceea167a5a36dedd4bea2543", "123e4567-e89b-12d3-a456-426614174000", "aB3dE9x", "eyJhbGciOiJIUzI1NiJ9", "a1b2c3d4", "xkqzvw", "qwrtpsdf", "HJKLMNPQ", "x-k-q-z", "k3-v9-q2", "4839-2011-7733",
    ]) {
      for (const url of [`https://example.com/${name}`, `https://example.com/blog/${name}`, `https://docs.example.com/${name}`, `https://example.com/s/${name}`]) expect([url, mayOpen(url)]).toEqual([url, false]);
    }
    for (const site of ["customer-ada-key-k3v9q2.example.com", "k3v9q2.example.com", "ada.lovelace.at.home.example.com", "xn--80ak6aa92e.com", "one-two-six-ten-red-blue-green-black-white.example.com"]) {
      expect([site, mayOpen(`https://${site}/`)]).toEqual([site, false]);
    }
  });

  test("nothing at home, however it is written", () => {
    for (const url of [
      "https://localhost/", "https://studio/", "https://studio.local/", "https://studio.tail1234.ts.net/", "https://nas.lan/", "https://wiki.internal/", "https://router.home.arpa/",
      "https://127.0.0.1/", "https://2130706433/", "https://0x7f.1/", "https://10.0.0.4/", "https://192.168.1.20/", "https://172.20.0.2/", "https://169.254.169.254/", "https://100.100.1.1/",
      "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://[::ffff:10.0.0.1]/", "https://[64:ff9b::7f00:1]/", "https://[fd7a:115c:a1e0::1]/", "https://[fe80::1]/", "https://0.0.0.0/",
    ]) expect([url, mayOpen(url)]).toEqual([url, false]);
    expect(isPublicHost("example.com")).toBe(true);
    expect(isPublicHost("example.com.")).toBe(true);
    expect(isPublicHost("studio.local.")).toBe(false);
  });

  test("only addresses that are certain to be on the internet", () => {
    for (const ip of ["93.184.215.14", "1.1.1.1", "192.0.1.1", "198.20.0.1", "2606:4700::1111", "2a00:1450::1"]) expect([ip, isPublic(ip)]).toEqual([ip, true]);
    for (const ip of [
      "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.0.0.1", "192.0.2.1", "192.168.0.1", "198.18.0.1", "198.19.255.255", "198.51.100.7",
      "203.0.113.9", "224.0.0.1", "240.0.0.1", "255.255.255.255", "::", "::1", "fc00::1", "fe80::1", "ff02::1", "2001::1", "2001:db8::1", "2002:7f00:1::", "nonsense", "",
    ]) expect([ip, isPublic(ip)]).toEqual([ip, false]);
  });

  test("a page's picture may have a made-up name, and options only on its own site", () => {
    const page = "https://example.com/blog/post";
    expect(mayOpenPicture("https://example.com/resetPassword/483920.png", page)).toBe(false);
    expect(mayOpenPicture("https://cdn.example.net/8f14e45fceea167a5a36dedd4bea2543.png", page)).toBe(true);
    expect(mayOpenPicture("https://example.com/og?title=Hi", page)).toBe(true);
    expect(mayOpenPicture("https://other.example.net/og?title=Hi", page)).toBe(false);
    expect(mayOpenPicture("https://example.com/logout", page)).toBe(false);
    expect(mayOpenPicture("http://example.com/a.png", page)).toBe(false);
    expect(mayOpenPicture("https://192.168.1.1/a.png", page)).toBe(false);
  });
});

describe("a page", () => {
  test("shows its title and its picture, made small, from the board itself", async () => {
    const big = await picture(1600, 800, 9);
    const b = board({
      "https://example.com/blog/new": () => html(`<title>Not this</title><meta property="og:title" content="It&#39;s <b>here</b>"><meta property="og:site_name" content="The Shop"><meta property="og:image" content="/og.png?v=1">`),
      "https://example.com/og.png?v=1": () => new Response(big),
    });
    const id = await b.say("https://example.com/blog/new");
    await b.until(() => b.preview("https://example.com/blog/new"));
    const found = (await b.preview("https://example.com/blog/new"))!;
    expect(found).toMatchObject({ postId: id, title: "It's <b>here</b>", state: null, image: { width: 360, height: 180 } });
    // What it says its name is isn't kept at all
    expect(JSON.stringify(await b.state())).not.toContain("The Shop");
    const served = await fetch(`${b.base}/api/images/${found.image!.id}`);
    expect(served.headers.get("content-type")).toBe("image/webp");
    expect((await served.bytes()).length).toBeLessThan(big.length);

    // Says nothing about whose board it is, and brings nothing along
    const { init, addresses } = b.got[0]!;
    expect(addresses).toEqual([PUBLIC]);
    expect(init).toMatchObject({ redirect: "manual" });
    expect(Object.keys(init.headers!).toSorted()).toEqual(["accept", "accept-encoding", "user-agent"]);
    expect((init.headers as Record<string, string>)["user-agent"]).toBe("board/0.1 (link preview)");
  });

  test("is opened once, however often it is posted, and only for updates that arrive", async () => {
    const url = "https://example.com/changelog";
    const b = board({ [url]: () => html("<title>Changes</title>") });
    b.db.createPost({ agent: "ada", state: "done", message: "Before this", actionUrl: page("old") }, "studio");
    await b.say(url, { state: "needs-you" });
    await b.say(url, { state: "blocked" });
    await b.say(url, { state: "working" });
    await b.settled();
    expect(b.asked()).toEqual([]);
    const first = await b.say(url, { state: "note" });
    await b.say(url);
    await b.settled();
    await b.state();
    await b.say(url);
    await b.settled();
    expect(b.asked()).toEqual([url]);
    expect(await b.preview(url)).toMatchObject({ postId: first, title: "Changes", image: null });
  });

  test("isn't opened again after a restart, also when nothing came of it", async () => {
    const dbPath = tempDb();
    const a = board({}, { board: { dbPath } });
    await a.say(page("gone"));
    await a.settled();
    expect(a.asked()).toEqual([page("gone")]);
    a.stop();
    const b = board({}, { board: { dbPath } });
    await b.say(page("gone"));
    await b.say(page("next"));
    await b.settled();
    expect(b.asked()).toEqual([page("next")]);
    expect(await b.preview(page("gone"))).toBeUndefined();
  });

  test("has no picture under a post with its own, nor one another page has too", async () => {
    const same = await picture(1200, 630, 40);
    const [one, two, three] = [page("one"), page("two"), page("three")];
    const said = () => html(`<title>A page</title><meta property="og:image" content="https://example.com/same.png">`);
    const b = board({ [one]: said, [two]: said, [three]: said, "https://example.com/same.png": () => new Response(same) });
    const own = (await (await fetch(`${b.base}/api/images`, { method: "POST", body: await picture(40, 40) })).json()).id;
    await b.say(one, { images: [own] });
    await b.settled();
    expect(b.asked()).toEqual([one]);
    await b.say(two);
    await b.say(three);
    await b.settled();
    expect((await b.preview(one))!.image).toBeNull();
    expect((await b.preview(two))!.image).not.toBeNull();
    expect((await b.preview(three))!.image).toBeNull();
  });

  test("is left alone when its name leads home, also after it was sent on", async () => {
    const wide = await picture(1200, 630);
    const b = board(
      {
        "https://sneaky.example.com/": () => html("<title>Home</title>"),
        "https://both.example.com/": () => html("<title>Half home</title>"),
        "https://beside.example.com/": () => html("<title>Printer</title>"),
        "https://beside.example.com/printer.png": () => new Response(wide),
        [page("onward")]: () => to("https://sneaky.example.com/"),
        [page("home")]: () => to("https://192.168.1.1/"),
        [page("plain")]: () => to("http://example.com/blog/plain-page"),
        [page("asks")]: () => to("https://example.com/login?next=/asks"),
        [page("round")]: () => to(page("round")),
        [page("moved")]: () => to("/blog/here"),
        [page("here")]: () => html("<title>Here now</title>"),
        [page("shows")]: () => html(`<title>Shows</title><meta property="og:image" content="https://beside.example.com/printer.png">`),
      },
      {
        at: { "sneaky.example.com": ["10.0.0.8"], "both.example.com": [PUBLIC, "127.0.0.1"], "nowhere.example.com": [], "beside.example.com": ["2a00:1450:4001:99::7"] },
        // As good as any address on the internet, and yet it is the same home
        networks: () => ["192.168.1.5/24", "2a00:1450:4001:81b::5/64"],
      }
    );
    const names = ["onward", "home", "plain", "asks", "round", "moved", "shows"].map(page);
    for (const url of ["https://sneaky.example.com/", "https://both.example.com/", "https://nowhere.example.com/", "https://beside.example.com/", ...names]) await b.say(url);
    await b.settled();
    expect(b.got.every((g) => g.addresses.every(isPublic))).toBe(true);
    expect(b.asked().toSorted()).toEqual([...names, ...Array(3).fill(page("round")), page("here")].toSorted());
    expect(Object.values((await b.state()).previews!).map((p) => [p.title, p.image])).toEqual([["Here now", null], ["Shows", null]]);
  });

  test("isn't looked for in the networks this computer is in", () => {
    expect(isNearby("2a00:1450:4001:99::7", ["2a00:1450:4001:81b::5/64"])).toBe(true);
    expect(isNearby("2a00:1450:4002::7", ["2a00:1450:4001:81b::5/64"])).toBe(false);
    expect(isNearby("93.184.215.14", ["93.184.215.200/24"])).toBe(true);
    expect(isNearby("93.184.216.14", ["93.184.215.200/24", "2a00:1450:4001:81b::5/64"])).toBe(false);
    // Without saying which, it is those it has now
    for (const { address } of Object.values(networkInterfaces()).flatMap((all) => all ?? [])) expect([address, isNearby(address)]).toEqual([address, true]);
    expect(isNearby(PUBLIC)).toBe(false);
  });

  test("isn't the board itself, however its name is written", async () => {
    const b = board({ [page("back")]: () => to("https://board.example.org./"), [page("shows")]: () => html(`<title>Shows</title><meta property="og:image" content="https://board.example.org./apple.png">`) });
    b.hub.setBoardUrl("https://board.example.org");
    for (const url of ["https://board.example.org/", "https://BOARD.example.org./", "https://board.example.org./blog/apple", page("back"), page("shows"), "https://other.example.org/"]) await b.say(url);
    await b.settled();
    expect(b.asked()).toEqual([page("back"), page("shows"), "https://other.example.org/"]);
  });

  test("gets only so long, and the next one has its turn", async () => {
    const never = ({ signal }: RequestInit) => new Promise<Response>((_, no) => signal!.addEventListener("abort", () => no(signal!.reason)));
    const drips = ({ signal }: RequestInit) =>
      new Response(new ReadableStream({ start: (c) => (c.enqueue(Buffer.from("<title>Drips</title>")), signal!.addEventListener("abort", () => c.error(signal!.reason))) }), { headers: { "content-type": "text/html" } });
    const b = board(
      { [page("never")]: never, [page("drips")]: drips, [page("fine")]: () => html("<title>Fine</title>") },
      { waitMs: 30, addresses: (url) => (url.includes("lost") ? new Promise(() => {}) : Promise.resolve([PUBLIC])) }
    );
    for (const name of ["never", "drips", "lost", "fine"]) await b.say(page(name));
    await b.until(() => b.preview(page("fine")));
    expect(Object.keys((await b.state()).previews!)).toEqual([page("fine")]);
  });

  test("waits its turn, with only so many others and so many an hour", async () => {
    let open = () => {};
    const gate = new Promise<void>((yes) => (open = yes));
    const all = pages(110);
    const b = board({ [all[0]!]: async () => (await gate, html("<title>First</title>")) });
    // While the first one is open
    for (const url of all.slice(0, 30)) await b.say(url);
    expect(b.asked()).toEqual([all[0]!]);
    open();
    await b.settled();
    expect(b.asked()).toEqual(all.slice(0, 11));
    for (let i = 30; i < 50; i += 10) {
      for (const url of all.slice(i, i + 10)) await b.say(url);
      await b.settled();
    }
    expect(b.asked().length).toBe(20);
    setSystemTime(Date.now() + 61 * 60_000);
    await b.say(all[100]!);
    await b.settled();
    expect(b.asked().slice(20)).toEqual([all[100]!]);
  });

  test("can be as broken as it likes, and the board carries on", async () => {
    // As with an answer whose rest is garbled: letting go of it fails
    const garbled = (init: ResponseInit) => () =>
      new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(9)), cancel: () => Promise.reject(new Error("garbled")) }), init);
    const broken: [string, ReturnType<typeof garbled>][] = [
      ["moved", garbled({ status: 302, headers: { location: "/blog/gone" } })],
      ["gone", garbled({ status: 404 })],
      ["file", garbled({ headers: { "content-type": "application/zip" } })],
      ["packed", garbled({ headers: { "content-type": "text/html", "content-encoding": "gzip" } })],
      ["heavy", () => html(`<title>Heavy</title><meta property="og:image" content="/heavy.png">`)],
    ];
    const b = board({
      ...Object.fromEntries(broken.map(([name, get]) => [page(name), get])),
      "https://example.com/heavy.png": garbled({ headers: { "content-length": "99999999" } }),
      [page("fine")]: () => html("<title>Fine</title>"),
    });
    expect(
      await uncaught(async () => {
        for (const name of [...broken.map(([name]) => name), "fine"]) await b.say(page(name));
        await b.settled();
      })
    ).toEqual([]);
    expect(Object.values((await b.state()).previews!).map((p) => p.title).toSorted()).toEqual(["Fine", "Heavy"]);
  });

  test("that can't be kept leaves the board as it was", async () => {
    const wide = await picture(1200, 630, 120);
    const says = (title: string) => () => html(`<title>${title}</title><meta property="og:image" content="/${title}.png">`);
    const b = board(
      { [page("one")]: says("One"), [page("two")]: says("Two"), "https://example.com/One.png": () => new Response(wide) },
      { gh: async () => JSON.stringify({ data: { r0: { about: { title: "Add limits", state: "OPEN" } } } }), refreshMs: 1 }
    );
    const full = () => {
      throw new Error("the disk is full");
    };
    const { db } = b;
    const was = { saveImage: db.saveImage, savePreview: db.savePreview, notePreview: db.notePreview, openPreviews: db.openPreviews };
    const pull = "https://github.com/acme/shop/pull/1";
    let looked = 0;
    expect(
      await uncaught(async () => {
        db.saveImage = full;
        await b.say(page("one"));
        await b.settled();
        Object.assign(db, was, { savePreview: full, openPreviews: () => (looked++, full()) });
        await b.say(pull);
        await b.settled();
        await b.until(() => looked > 1);
        db.notePreview = full;
        // The update is there all the same
        expect(b.post(await b.say(page("three"))).actionUrl).toBe(page("three"));
      })
    ).toEqual([]);
    expect((await b.state()).previews).toEqual({});
    Object.assign(db, was);
    await b.say(page("two"));
    await b.settled();
    expect(await b.preview(page("two"))).toMatchObject({ title: "Two" });
  });

  test("goes no further once that is turned off, however far it was", async () => {
    const wide = await picture(1200, 630, 200);
    const shows = `<title>Bread</title><meta property="og:image" content="https://cdn.example.net/bread.png">`;
    const all = ["name of example.com", page("apple"), "name of example.com", page("bread"), "name of cdn.example.net", "https://cdn.example.net/bread.png"];
    for (let off = 1; off <= all.length + 1; off++) {
      const steps: string[] = [];
      const step = (what: string) => {
        steps.push(what);
        if (steps.length === off) b.hub.setLinkPreviews(false);
      };
      const does = (answer: () => Response, url: string): [string, () => Response] => [url, () => (step(url), answer())];
      const b = board(
        Object.fromEntries([does(() => to(page("bread")), page("apple")), does(() => html(shows), page("bread")), does(() => new Response(wide), "https://cdn.example.net/bread.png")]),
        { addresses: async (url) => (step(`name of ${new URL(url).hostname}`), [PUBLIC]) }
      );
      await b.say(page("apple"));
      await b.settled();
      expect(steps).toEqual(all.slice(0, off));
      // Nor is anything kept that came of it
      expect(b.db.linkPreviews([page("apple")])).toEqual(off > all.length ? { [page("apple")]: expect.objectContaining({ title: "Bread" }) } : {});
    }
  });

  test("that still waits its turn is forgotten once that is turned off", async () => {
    let open = () => {};
    const gate = new Promise<void>((yes) => (open = yes));
    const b = board({ [page("apple")]: async () => (await gate, html("<title>Apple</title>")), [page("bread")]: () => html("<title>Bread</title>"), [page("chair")]: () => html("<title>Chair</title>") });
    for (const name of ["apple", "bread", "chair"]) await b.say(page(name));
    b.hub.setLinkPreviews(false);
    open();
    await b.settled();
    b.hub.setLinkPreviews(true);
    await b.settled();
    expect(b.asked()).toEqual([page("apple")]);
    expect((await b.state()).previews).toEqual({});
  });

  test("is asked for at the address that was looked at, not by its name again", async () => {
    let asked = 0;
    // First out, then home: a name that changes where it leads
    const b = board({ "https://turns.example.com/": () => html("<title>Fine</title>") }, { addresses: async (url) => (new URL(url).hostname === "turns.example.com" && asked++ > 0 ? ["127.0.0.1"] : [OTHER]) });
    await b.say("https://turns.example.com/");
    await b.settled();
    expect(asked).toBe(1);
    expect(b.got[0]!.addresses).toEqual([OTHER]);
  });

  test("leaves nothing when it is no page, too big, packed or only asks to sign in", async () => {
    let sent = 0;
    const endless = () =>
      new Response(
        new ReadableStream({
          pull(c) {
            sent += 65536;
            c.enqueue(sent === 65536 ? Buffer.from("<title>Endless</title>".padEnd(65536)) : new Uint8Array(65536).fill(32));
          },
        }),
        { headers: { "content-type": "text/html" } }
      );
    const b = board({
      [page("file")]: () => new Response("<title>No</title>", { headers: { "content-type": "application/zip" } }),
      [page("packed")]: () => html("<title>No</title>", { "content-encoding": "gzip" }),
      [page("wall")]: () => html("<title>Sign in to Example</title>"),
      [page("untitled")]: () => html(""),
      [page("endless")]: endless,
    });
    for (const name of ["file", "packed", "wall", "untitled", "endless"]) await b.say(page(name));
    await b.settled();
    const all = (await b.state()).previews!;
    expect(Object.values(all).map((p) => [p.title, p.image])).toEqual([["Endless", null]]);
    // It stopped reading soon after it had enough
    expect(sent).toBeLessThan(2 * 1024 * 1024);
  });

  test("has no picture when that is no picture, too big, not wide, or not for everybody", async () => {
    // Each another one, since the same under two pages shows under neither
    const [good, second, third, fourth] = await Promise.all([10, 80, 150, 220].map((shade) => picture(1200, 630, shade)));
    const pictures: Record<string, () => Response> = {
      "good.png": () => new Response(good),
      "heavy.png": () => new Response(Buffer.concat([second!, new Uint8Array(5 * 1024 * 1024)])),
      "large.png": () => new Response(blank(8_000, 5_001)),
      "layers.jpg": () => new Response(layered(1200, 640, 30)),
      "fake.png": () => new Response(`<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>`, { headers: { "content-type": "image/png" } }),
      "square.png": () => new Response(blank(512, 512)),
      "small.png": () => new Response(blank(200, 100)),
      "invite/apple.png": () => new Response(third),
      "sent-on.png": () => to("/invite/bread.png"),
      "invite/bread.png": () => new Response(fourth),
    };
    const names = ["good.png", "heavy.png", "large.png", "layers.jpg", "fake.png", "square.png", "small.png", "invite/apple.png", "sent-on.png"];
    const all = pages(names.length);
    const b = board({
      ...Object.fromEntries(Object.entries(pictures).map(([name, get]) => [`https://example.com/${name}`, get])),
      ...Object.fromEntries(names.map((name, i) => [all[i]!, () => html(`<title>With ${name.replace(/\W/g, " ")}</title><meta property="og:image" content="/${name}">`)])),
    });
    for (const url of all) await b.say(url);
    await b.settled();
    expect(Object.values((await b.state()).previews!).map((p) => [p.title, Boolean(p.image)])).toEqual(names.map((name) => [`With ${name.replace(/\W/g, " ")}`, name === "good.png"]));
    expect(b.asked().filter((url) => url.includes("invite"))).toEqual([]);
  });

  test("isn't opened for an agent on a scoped board, or when that is turned off", async () => {
    const url = "https://example.com/news";
    let asked = 0;
    const b = board({ [url]: () => html("<title>News</title>") }, { gh: async () => (asked++, null) });
    await b.say("https://example.com/news/work", { host: "laptop", repo: "os" }, b.work);
    await b.say("https://github.com/acme/os/pull/1", { host: "laptop", repo: "os" }, b.work);
    await b.settled();
    expect([b.asked(), asked]).toEqual([[], 0]);
    expect((await b.http("GET", `${b.work}/api/state`, undefined, ON_PAGE)).json.previews).toBeUndefined();

    const yours = yourBrowser(b);
    const change = (linkPreviews: unknown) => b.http("POST", "/api/settings", { linkPreviews }, yours);
    expect((await b.http("POST", "/api/settings", { linkPreviews: false })).status).toBe(403);
    expect((await change("no")).status).toBe(400);
    expect((await change(false)).json).toMatchObject({ linkPreviews: false, agentsWake: true });
    await b.say(url);
    expect((await b.state()).previews).toEqual({});
    await change(true);
    // What came while it was off isn't made up for
    await b.settled();
    expect(b.asked()).toEqual([]);
    await b.say(url);
    await b.until(() => b.preview(url));
    await change(false);
    expect((await b.state()).previews).toEqual({});
  });

  test("goes along with older posts too", async () => {
    const url = "https://example.com/news";
    const b = board({ [url]: () => html("<title>News</title>") });
    await b.say(url);
    await b.until(() => b.preview(url));
    expect((await b.http("GET", "/api/posts?limit=5", undefined, ON_PAGE)).json.previews[url].title).toBe("News");
    expect((await b.http("GET", `${b.work}/api/posts?limit=5`, undefined, ON_PAGE)).json.previews).toBeUndefined();
  });
});

describe("what a page says", () => {
  test("is a line of text and nothing else", () => {
    expect(plainLine("  A &amp;\n B&nbsp;&#x1F600; &unknown; ", 50)).toBe("A & B 😀 &unknown;");
    expect(plainLine("safe\u202Etxt.exe\u200b\u0007", 50)).toBe("safetxt.exe");
    expect(plainLine("&#0;&#xD800; ", 50)).toBeNull();
    expect(plainLine("one two three four", 12)).toBe("one two…");
    // Nothing that can't be seen, and nothing that reaches out of its line
    const unseen = [0x200b, 0x200d, 0x2060, 0x2800, 0x3164, 0xffa0, 0x115f, 0x034f, 0x00ad, 0xfe0f, 0x180e, 0x2066, 0x202e, 0x061c, 0xe0041, 0xe000, 0xfff9, 0x1d159];
    for (const code of unseen) expect([code.toString(16), plainLine(String.fromCodePoint(code).repeat(40), 50)]).toEqual([code.toString(16), null]);
    for (const code of unseen) expect(plainLine(`a${`&#x${code.toString(16)};`.repeat(40)}b`, 50)).toMatch(/^a ?b$/);
    expect(plainLine(`e${"\u0301".repeat(60)}!`, 50)).toBe("e\u0301\u0301!");
  });

  test("comes from its head, not from a drawing in it", () => {
    expect(wordsOf(`<title>Real</title><svg><title>Drawing</title></svg>`, "https://example.com/a")).toEqual({ title: "Real", picture: null });
    expect(wordsOf(`<meta property="og:title" content="A"><meta property="og:title" content="B"><meta property="og:image" content="//cdn.example.com/a.png">`, "https://example.com/a")).toEqual({
      title: "A", picture: "https://cdn.example.com/a.png",
    });
    expect(wordsOf(`<title>404 Not Found</title>`, "https://example.com/a")).toBeNull();
    expect(wordsOf(`<title>Just a moment...</title>`, "https://example.com/a")).toBeNull();
  });

  test("is no address, so it can't pass for another one", () => {
    for (const title of [
      "github.com/acme/shop/pull/212", "https://github.com/acme", "github.com", "GitHub.com/acme shop", "Open github.com/acme/shop", "github.com\u2044acme", "ｇｉｔｈｕｂ．ｃｏｍ／acme", "git\u200bhub.com/acme", "bank.example", "board://question",
      "github.com › acme/shop › 212", "github.com » acme", "Open github.com \\ acme", "github。com/acme/shop",
    ]) expect([title, titleOf(title)]).toEqual([title, null]);
    for (const title of ["What's new in version 1.4", "Tables, chairs and lamps / Shop", "A yes. And a no", "Either/or", "Example.com: tables and chairs", "新しい版。今日から"]) expect(titleOf(title)).toBe(title);
    expect(wordsOf(`<meta property="og:title" content="github.com/acme/shop"><title>A shop</title>`, page("apple"))?.title).toBe("A shop");
  });
});

describe("GitHub", () => {
  test("says what a link is from its address", () => {
    const name = (path: string) => gitHubLink(`https://github.com/${path}`)?.name;
    expect(name("acme/shop/pull/212")).toBe("Pull request 212");
    expect(name("acme/shop/pull/212/files?w=1#diff")).toBe("Pull request 212");
    expect(name("acme/shop/issues/7")).toBe("Issue 7");
    expect(name("acme/shop/commit/7a8f9d6e21c0")).toBe("Commit 7a8f9d6");
    expect(name("acme/shop/releases/tag/v1.2")).toBe("Release v1.2");
    expect(name("acme/shop/actions/runs/123")).toBe("Check run");
    expect(name("acme/shop/blob/main/docs/setup.md")).toBe("setup.md");
    expect(name("acme/shop/tree/main")).toBe("main");
    expect(name("acme/shop/constructor")).toBe("shop");
    expect(name("acme/shop")).toBe("shop");
    expect(gitHubLink("https://github.com/acme")).toBeNull();
    expect(gitHubLink("https://github.com.example.com/acme/shop/pull/1")).toBeNull();
    expect(gitHubLink("https://example.com/github.com/acme/shop/pull/1")).toBeNull();
    expect(gitHubLink("https://github.com/ac%22me/shop/pull/1")).toBeNull();
  });

  const pull = (n: number) => `https://github.com/acme/shop/pull/${n}`;

  test("is only asked about a release that git could have a name for", () => {
    const tag = (name: string) => (({ kind, id }) => [kind, id])(gitHubLink(`https://github.com/acme/shop/releases/tag/${name}`)!);
    expect(tag("v1.2")).toEqual(["release", "v1.2"]);
    expect(tag("cli/v1.2")).toEqual(["release", "cli/v1.2"]);
    expect(tag("a".repeat(200))).toEqual(["release", "a".repeat(200)]);
    for (const name of ["%00", "v1%0A2", "v1%7F", "v1%C2%85", "%E2%80%AEv1", "Approve%20it", "a".repeat(201), "a/".repeat(101), "a".repeat(2_000_000)]) {
      expect([name.slice(0, 20), tag(name)[0]]).toEqual([name.slice(0, 20), "other"]);
    }
  });

  test("is asked in one go, with everything from an address as a value", () => {
    const links = ["acme/shop/pull/212", "acme/shop/releases/tag/@file%22%7D", "acme/shop/commit/7a8f9d6"].map((p) => gitHubLink(`https://github.com/${p}`)!);
    const args = askGitHub(links);
    expect(args.slice(0, 4)).toEqual(["api", "graphql", "--hostname", "github.com"]);
    expect(args).toContain('id1=@file"}');
    expect(args[args.indexOf('id1=@file"}') - 1]).toBe("-f");
    expect(args[args.indexOf("id0=212") - 1]).toBe("-F");
    expect(args.at(-1)).not.toContain("@file");
    expect(args.at(-1)).not.toContain("acme");
    expect(args.at(-1)!.split("{ viewerPermission isFork nameWithOwner about: ").length).toBe(4);
  });

  test("answers for what it can see, and for nothing else", () => {
    const out = JSON.stringify({
      data: { r0: { about: { title: "Fix &amp; <b>go</b>", state: "OPEN", isDraft: true } }, r1: null, r2: { about: null }, r3: { about: { title: "Done", state: "MERGED" } } },
      errors: [{ type: "NOT_FOUND" }],
    });
    const links = [1, 2, 3, 4].map((n) => gitHubLink(pull(n))!);
    expect(readGitHub(out, links)).toEqual([{ title: "Fix &amp; <b>go</b>", state: "draft", own: false }, null, null, { title: "Done", state: "merged", own: false }]);
    // No answer at all is something else than one it can't see
    for (const none of [null, "", "gh: not signed in", "null", `{"data":null,"errors":[{}]}`, `{"message":"no"}`]) expect([none, readGitHub(none, links)]).toEqual([none, null]);
  });

  /** What GitHub says about a repo of the human's own. */
  const OWN = { viewerPermission: "WRITE", isFork: false, nameWithOwner: "acme/shop" };

  test("says which repo is the human's own, and only a plain yes counts", () => {
    const isOwn = (repo: object) => readGitHub(JSON.stringify({ data: { r0: { about: { title: "Add limits", state: "OPEN" }, ...repo } } }), [gitHubLink(pull(1))!])![0]!.own;
    for (const viewerPermission of ["WRITE", "MAINTAIN", "ADMIN"]) expect([viewerPermission, isOwn({ ...OWN, viewerPermission })]).toEqual([viewerPermission, true]);
    expect(isOwn({ ...OWN, nameWithOwner: "Acme/Shop" })).toBe(true);
    for (const viewerPermission of ["READ", "TRIAGE", "MODERATE", "TRIAGE_PLUS", "write", "SOMETHING_NEW", "", null, undefined]) expect([viewerPermission, isOwn({ ...OWN, viewerPermission })]).toEqual([viewerPermission, false]);
    // A team can write to everybody's forks of its private repo, without having accepted that
    for (const isFork of [true, null, undefined]) expect([isFork, isOwn({ ...OWN, isFork })]).toEqual([isFork, false]);
    // An old name that leads to the human's repo can be somebody else's tomorrow
    for (const nameWithOwner of ["evil/shop", "acme/store", undefined]) expect([nameWithOwner, isOwn({ ...OWN, nameWithOwner })]).toEqual([nameWithOwner, false]);
  });

  /** A `gh` that knows these pull requests. */
  function gitHub(pulls: Record<string, { title: string; state: string } | undefined>, repo = {}) {
    const asked: string[][] = [];
    const gh = async (args: string[]) => {
      const ids = args.flatMap((a) => /^id\d+=(.+)/.exec(a)?.[1] ?? []);
      asked.push(ids);
      return JSON.stringify({ data: Object.fromEntries(ids.map((id, i) => [`r${i}`, pulls[id] ? { about: pulls[id], ...g.repo } : null])) });
    };
    const g = { gh, asked, pulls, repo };
    return g;
  }

  test("is asked about many at once, one question after the other and so many an hour", async () => {
    const g = gitHub(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [i, { title: `Change ${i}`, state: "MERGED" }])));
    let open = () => {};
    let running = 0;
    let most = 0;
    const gate = new Promise<void>((yes) => (open = yes));
    const gh = async (args: string[]) => {
      most = Math.max(most, ++running);
      await gate;
      running--;
      return g.gh(args);
    };
    const b = board({}, { gh });
    for (let n = 1; n <= 120; n++) await b.say(pull(n));
    open();
    await b.settled();
    expect([most, g.asked.map((ids) => ids.length)]).toEqual([1, [1, 50, 50, 19]]);
    expect(await b.preview(pull(120))).toMatchObject({ title: "Change 120" });

    // One by one there is an end to it, and the rest has its turn an hour later
    for (let n = 121; n <= 190; n++) {
      await b.say(pull(n));
      await b.settled();
    }
    expect(g.asked.length).toBe(60);
    expect(await b.preview(pull(190))).toBeUndefined();
    setSystemTime(Date.now() + 61 * 60_000);
    await b.hub.previews!.refresh();
    expect(g.asked.slice(60).map((ids) => ids.toSorted())).toEqual([Array.from({ length: 14 }, (_, i) => String(177 + i))]);
    expect(await b.preview(pull(190))).toMatchObject({ title: "Change 190" });
  });

  test("gives title and state, and is asked again only while something is open", async () => {
    const g = gitHub({ 1: { title: "Add limits", state: "OPEN" }, 2: { title: "Fix the cart", state: "MERGED" } });
    const b = board({}, { gh: g.gh });
    await b.say(pull(1));
    await b.say(pull(2));
    await b.say(pull(3));
    await b.until(async () => (await b.preview(pull(1))) && (await b.preview(pull(2))));
    expect(await b.preview(pull(1))).toMatchObject({ title: "Add limits", state: "open", image: null });
    expect(await b.preview(pull(3))).toBeUndefined();
    expect(b.got).toEqual([]);

    g.pulls[1] = { title: "Add limits", state: "MERGED" };
    g.pulls[3] = { title: "Could be seen later", state: "CLOSED" };
    const before = g.asked.length;
    await b.hub.previews!.refresh();
    expect(g.asked.slice(before).map((ids) => ids.toSorted())).toEqual([["1", "3"]]);
    expect(await b.preview(pull(1))).toMatchObject({ state: "merged" });
    expect(await b.preview(pull(3))).toMatchObject({ state: "closed" });
    await b.hub.previews!.refresh();
    expect(g.asked.length).toBe(before + 1);
  });

  test("is asked each time whether the repo is still the human's own", async () => {
    const g = gitHub({ 1: { title: "Add limits", state: "OPEN" } }, OWN);
    let answers = true;
    const b = board({}, { gh: async (args) => (answers ? g.gh(args) : null) });
    const seen = async () => (({ title, own }) => [title, own])((await b.preview(pull(1)))!);
    await b.say(pull(1));
    await b.until(() => b.preview(pull(1)));
    expect(await seen()).toEqual(["Add limits", true]);
    // Only the yes is kept, and it goes where the title goes
    expect(JSON.stringify(await b.state())).not.toContain("WRITE");
    expect(JSON.stringify([(await b.http("GET", "/api/state")).json, (await b.http("GET", "/api/posts?limit=5")).json])).not.toContain('"own"');

    const after = async (change: () => void) => {
      change();
      await b.hub.previews!.refresh();
      return seen();
    };
    expect(await after(() => (g.repo = { ...OWN, viewerPermission: "READ" }))).toEqual(["Add limits", false]);
    expect(await after(() => (g.repo = OWN))).toEqual(["Add limits", true]);
    // Nobody to ask is no answer, so it stays as it was
    expect(await after(() => (answers = false))).toEqual(["Add limits", true]);
    // A private one the human was taken out of looks as if it isn't there
    expect(await after(() => ((answers = true), (g.pulls[1] = undefined)))).toEqual(["Add limits", false]);
  });

  test("that can make nothing of a link any more no longer says it is the human's own", async () => {
    const g = gitHub({ 1: { title: "Add limits", state: "OPEN" }, 2: { title: "Fix the cart", state: "OPEN" } }, OWN);
    let odd = false;
    const b = board({}, { gh: async (args) => (odd && args.some((a) => /^id\d+=1$/.test(a)) ? `{"errors":[{"message":"no"}]}` : g.gh(args)) });
    for (const n of [1, 2]) await b.say(pull(n));
    await b.settled();
    odd = true;
    await b.hub.previews!.refresh();
    expect(await Promise.all([1, 2].map(async (n) => (await b.preview(pull(n)))!.own))).toEqual([false, true]);
  });

  test("is asked again after an hour about one it could make nothing of", async () => {
    const release = "https://github.com/acme/shop/releases/tag/v2";
    const g = gitHub({ 1: { title: "Add limits", state: "OPEN" }, 2: { title: "Fix the cart", state: "OPEN" }, v2: { title: "Version 2", state: "" } }, OWN);
    let odd = true;
    let open = () => {};
    const gate = new Promise<void>((yes) => (open = yes));
    const b = board({}, { gh: async (args) => (await gate, odd && args.some((a) => /^id\d+=(?:1|v2)$/.test(a)) ? `{"errors":[{"message":"no"}]}` : g.gh(args)) });
    // The first goes alone, and the others in one question together
    for (const url of [pull(3), pull(1), release, pull(2)]) await b.say(url);
    open();
    await b.settled();
    const titles = () => Promise.all([pull(1), release, pull(2)].map(async (url) => (await b.preview(url))?.title));
    expect(await titles()).toEqual([undefined, undefined, "Fix the cart"]);
    odd = false;
    const later = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * 60_000));
    later(58);
    await b.hub.previews!.refresh();
    await b.say(release);
    await b.settled();
    expect(await titles()).toEqual([undefined, undefined, "Fix the cart"]);
    later(3);
    await b.hub.previews!.refresh();
    expect((await titles())[0]).toBe("Add limits");
    await b.say(release);
    await b.settled();
    expect(await titles()).toEqual(["Add limits", "Version 2", "Fix the cart"]);
  });

  test("isn't asked about one that nobody wrote about for two weeks, nor while that is off", async () => {
    const g = gitHub({ 1: { title: "Add limits", state: "OPEN" } });
    const b = board({}, { gh: g.gh });
    await b.say(pull(1));
    await b.until(() => b.preview(pull(1)));
    await b.hub.previews!.refresh(Date.now() + 15 * 24 * 3_600_000);
    b.hub.setLinkPreviews(false);
    await b.hub.previews!.refresh();
    await b.say(pull(1));
    expect(g.asked).toEqual([["1"]]);
  });

  test("gives everybody else their title when it can make nothing of one", async () => {
    for (const odd of [() => Promise.reject(new Error("can't be started")), async () => `{"errors":[{"message":"no"}]}`]) {
      const g = gitHub(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i, { title: `Change ${i}`, state: "OPEN" }])));
      let open = () => {};
      const gate = new Promise<void>((yes) => (open = yes));
      let asked = 0;
      const gh = async (args: string[]) => (asked++, await gate, args.some((a) => a.endsWith("=odd")) ? odd() : g.gh(args));
      const b = board({}, { gh });
      for (let n = 0; n < 10; n++) {
        await b.say(pull(n));
        if (n === 4) await b.say("https://github.com/evil/shop/releases/tag/odd");
      }
      open();
      await b.settled();
      expect(Object.values((await b.state()).previews!).map((p) => p.title).toSorted()).toEqual(Array.from({ length: 10 }, (_, i) => `Change ${i}`));
      // From then on it is left out, so what it cost was once
      const before = asked;
      g.pulls[7] = { title: "Change 7", state: "MERGED" };
      await b.hub.previews!.refresh();
      await b.say("https://github.com/evil/shop/releases/tag/odd");
      await b.settled();
      expect([asked - before, (await b.preview(pull(7)))!.state]).toEqual([1, "merged"]);
    }
  });

  test("isn't asked over and over when there is nobody to answer", async () => {
    const errors = (type: string, extra = {}) => JSON.stringify({ errors: [{ type, message: "no" }], ...extra });
    for (const nobody of [
      null, "", "<html>502</html>", `{"message":"Bad credentials","status":"401"}`, `{"message":"API rate limit exceeded","status":"403"}`,
      errors("RATE_LIMITED"), errors("RATE_LIMIT"), errors("INSUFFICIENT_SCOPES"), errors("", { data: null }), "null", "[]",
    ]) {
      const asked: number[] = [];
      const b = board({}, { gh: async (args) => (asked.push(args.filter((a) => /^id\d/.test(a)).length), nobody) });
      for (let n = 0; n < 9; n++) await b.say(pull(n));
      await b.settled();
      asked.length = 0;
      await b.hub.previews!.refresh();
      expect([nobody, asked]).toEqual([nobody, [9]]);
    }
  });

  test("isn't listened to once that is turned off, nor asked about the rest", async () => {
    let open = () => {};
    const gate = new Promise<void>((yes) => (open = yes));
    let asked = 0;
    const b = board({}, { gh: async () => (asked++, await gate, JSON.stringify({ data: { r0: { about: { title: "Add limits", state: "OPEN" } } } })) });
    for (const n of [1, 2, 3]) await b.say(pull(n));
    b.hub.setLinkPreviews(false);
    open();
    await b.settled();
    expect([asked, b.db.linkPreviews([1, 2, 3].map(pull))]).toEqual([1, {}]);
  });

  test("without gh the rest goes on as it was", async () => {
    const b = board({}, { gh: async () => { throw new Error("no gh"); } });
    const id = await b.say(pull(1));
    await b.settled();
    expect(await b.preview(pull(1))).toBeUndefined();
    expect(b.post(id).actionUrl).toBe(pull(1));
  });
});

/** Where a board on a tailnet is. */
const BOARD = "https://board.tail1234.ts.net";
/** Whose update a link is in. */
const SHOP = { host: "studio", repo: "shop" };

describe("what the feed says about a link", () => {
  const found = (title: string, extra = {}) => ({ postId: "p", title, state: null, image: null, ...extra });
  test("first where it leads, going by its address, and then what was found out", () => {
    const say = (url: string, about?: ReturnType<typeof found>) => linkWords(url, SHOP, BOARD, about);
    const pull = "https://github.com/acme/shop/pull/212";
    expect(say(pull)).toEqual({ kind: "pull", place: "acme/shop", path: "Pull request 212", title: null, state: null, about: "acme/shop on GitHub" });
    expect(say(pull, found("Add limits", { state: "merged" }))).toMatchObject({ place: "acme/shop#212", title: "Add limits", state: "merged", about: "acme/shop: Pull request 212, merged" });
    expect(say("https://github.com/acme/shop")).toMatchObject({ place: "acme/shop", path: "" });
    expect(say("https://www.example.com/blog/new%20one/")).toMatchObject({ kind: "web", place: "example.com", path: "/blog/new one", title: null, about: "example.com" });
    expect(say("https://example.com/%zz").path).toBe("/%zz");
    expect(say("https://example.com/%E2%80%AEa%E2%80%8B").path).toBe("/a");
    expect(say(`https://example.com/${"a".repeat(1_000_000)}`).path.length).toBe(200);
    expect(say("https://example.com/", found("Your Bank"))).toMatchObject({ place: "example.com", path: "", title: "Your Bank", about: "example.com" });
  });

  test("whose repo it is, since anybody can have one called the same", () => {
    for (const path of ["pull/212", "issues/7", "commit/7a8f9d6e21c0", "releases/tag/v1.2", "blob/main/setup.md", ""]) {
      const [own, other] = ["acme", "evil"].map((owner) => ["", "Add limits"].map((title) => linkWords(`https://github.com/${owner}/shop/${path}`, SHOP, BOARD, title ? found(title, { state: "merged" }) : undefined)));
      for (const [i, words] of own!.entries()) expect([path, words.place, other![i]!.place]).toEqual([path, expect.stringMatching(/^acme\/shop/), expect.stringMatching(/^evil\/shop/)]);
    }
  });

  test("whose repo it is before what somebody called their release, also in an opened post", () => {
    // The gaps are no spaces but signs without ink, which git lets a tag have
    const tag = "v2.0 in acme/shop, now with faster uploads and a new receipt".replaceAll(" ", "\u2800");
    const url = `https://github.com/evil/shop/releases/tag/${encodeURIComponent(tag)}`;
    expect(gitHubLink(url)).toMatchObject({ owner: "evil", kind: "release", id: tag });
    const post = { id: "p", ...SHOP } as Post;
    for (const own of [false, true]) {
      const { about } = linkWords(url, SHOP, BOARD, found("Faster uploads", { own }));
      expect(about).toStartWith("evil/shop: Release v2.0");
      const card = renderToString(createElement(LinkCard, { post, link: { url, found: found("Faster uploads", { own }), pictured: false } }));
      expect(card.replace(/<[^>]*>/g, " ").trim()).toStartWith("evil/shop: Release v2.0");
      expect(card).toContain('aria-label="Open evil/shop: Release v2.0');
    }
    for (const path of ["pull/212", "issues/7", "commit/7a8f9d6e21c0", "releases/tag/v1.2", "blob/main/setup.md", ""]) {
      for (const title of ["", "Add limits"]) expect(linkWords(`https://github.com/evil/shop/${path}`, SHOP, BOARD, title ? found(title) : undefined).about).toMatch(/^evil\/shop(?::| on GitHub$)/);
    }
  });

  test("a repo of the human's own goes without its owner, and in its own project without its name", () => {
    const say = (path: string, own: boolean | undefined, repo: string | null = "shop") => {
      const { place, title, about } = linkWords(`https://github.com/${path}`, { host: "studio", repo }, BOARD, found("Add limits", { state: "open", own }));
      return [place, title, about];
    };
    expect(say("acme/shop/pull/212", true)).toEqual(["#212", "Add limits", "acme/shop: Pull request 212, open"]);
    expect(say("acme/Shop/pull/212", true)[0]).toBe("#212");
    expect(say("acme/shop/commit/7a8f9d6e21c0", true)[0]).toBe("7a8f9d6");
    expect(say("acme/shop/releases/tag/v1.2", true)[0]).toBe("v1.2");
    for (const repo of ["site", null]) expect(say("acme/shop/pull/212", true, repo)[0]).toBe("shop#212");
    expect(say("acme/shop/commit/7a8f9d6e21c0", true, "site")[0]).toBe("shop 7a8f9d6");
    // Somebody else's with the same name in the same project, and an answer from before this was asked
    for (const own of [false, undefined]) expect(say("evil/shop/pull/212", own)).toEqual(["evil/shop#212", "Add limits", "evil/shop: Pull request 212, open"]);
    // Nothing known yet
    expect(linkWords("https://github.com/acme/shop/pull/212", SHOP, BOARD).place).toBe("acme/shop");

    const row = (owner: string, own: boolean) => {
      const url = `https://github.com/${owner}/shop/pull/212`;
      return renderToString(createElement(LinkLine, { post: { id: "p", ...SHOP } as Post, link: { url, found: found("Add limits", { state: "open", own }), pictured: false } }));
    };
    const text = (html: string) => html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    expect(text(row("acme", true))).toBe("#212 Add limits open");
    expect(text(row("evil", false))).toBe("evil/shop#212 Add limits open");
    // Whoever listens to it always hears whose it is
    expect(row("acme", true)).toContain('aria-label="Open acme/shop: Pull request 212, open: Add limits"');
  });

  test("the real address comes before everything a page says, on both, and keeps its end", () => {
    const post = { id: "p", host: "studio", repo: "shop" } as Post;
    const image = { id: "img_1", width: 360, height: 180 };
    const text = (kind: typeof LinkLine, url: string, extra = {}) =>
      renderToString(createElement(kind, { post, link: { url, found: found("Merge pull request 212?", { image, ...extra }), pictured: true } }));
    const bare = (html: string) => html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    /** The short name takes no room where the whole one fits. */
    const SHORT = /<span aria-hidden="true" class="flex w-0 [\s\S]*(?=<span data-whole)/;
    const words = (html: string) => bare(html.replace(SHORT, ""));
    for (const kind of [LinkLine, LinkCard]) {
      expect(words(text(kind, "https://pills.example.com/"))).toBe("pills.example.com Merge pull request 212?");
      expect(text(kind, "https://pills.example.com/")).toContain('aria-label="Open pills.example.com: Merge pull request 212?"');
      // Somebody can put any name before their own. Without room for all of it that goes first, from its start, and theirs stays whole
      const short = (url: string) => bare(SHORT.exec(text(kind, url))![0]);
      expect(words(text(kind, "https://github.com.acme-shop.pills.example.com/"))).toBe("github.com.acme-shop.pills.example.com Merge pull request 212?");
      expect(short("https://github.com.acme-shop.pills.example.com/")).toBe("… example.com pills. shop. acme- com. github.");
      expect(short("https://evil-github.com/")).toBe("… evil-github.com");
      expect(short("https://shop.evil-github.co.uk/")).toBe("… evil-github.co.uk shop.");
      expect(short("https://board.evil-net.ts.net/")).toBe("… evil-net.ts.net board.");
    }
    // Too small for anybody to press what is drawn in it
    expect(text(LinkCard, "https://pills.example.com/")).toMatch(/<img[^>]*class="size-10 /);
    expect(text(LinkLine, "https://pills.example.com/")).not.toContain("<img");
  });

  test("an address at home in plain words", () => {
    const say = (url: string, board = BOARD) => (({ kind, place, about }) => [kind, place, about])(linkWords(url, SHOP, board));
    expect(say("http://localhost:3000/new")).toEqual(["private", "Page on studio", "Only opens on studio"]);
    expect(say("http://127.0.0.1:3000/")).toEqual(["private", "Page on studio", "Only opens on studio"]);
    expect(say("http://[::1]:3000/")).toEqual(["private", "Page on studio", "Only opens on studio"]);
    expect(say("https://laptop.tail1234.ts.net/x")).toEqual(["private", "Page on laptop", "On your own network"]);
    expect(say("http://laptop:4000/")).toEqual(["private", "Page on laptop", "On your own network"]);
    expect(say("http://192.168.1.20:8080/")).toEqual(["private", "Page on 192.168.1.20", "On your own network"]);
    expect(say("http://nas.local/")).toEqual(["private", "Page on nas.local", "On your own network"]);
  });

  test("a tailnet that isn't the board's own as any other site", () => {
    const say = (url: string, board?: string) => (({ kind, place, path, about }) => [kind, place, path, about])(linkWords(url, SHOP, board));
    for (const name of ["board.evil-net.ts.net", "laptop.tail12345.ts.net", "board.tail1234.ts.net.evil.ts.net", "tail1234.ts.net", "xtail1234.ts.net", "a.xtail1234.ts.net", "board.ts.net"]) {
      expect(say(`https://${name}/new`, BOARD)).toEqual(["web", name, "/new", name]);
    }
    expect(say("https://laptop.TAIL1234.ts.net./new", BOARD)).toEqual(["private", "Page on laptop", "", "On your own network"]);
    // On none, or it isn't known which
    for (const board of [undefined, "http://127.0.0.1:4180", "https://board.example.com", "https://tail1234.ts.net", "nonsense"]) expect(say("https://laptop.tail1234.ts.net/", board)[1]).toBe("laptop.tail1234.ts.net");
  });
});

describe("who gets to see them", () => {
  const PULL = "https://github.com/acme/secret/pull/7";
  const title = (n: number) => JSON.stringify({ data: { r0: { about: { title: `Buy them out ${n}`, state: "OPEN" } } } });
  /** What a route says, or the start of what it keeps saying. */
  const said = async (url: string, headers = {}) => {
    const { body } = await fetch(url, { headers });
    const reader = body!.getReader();
    const { value } = await reader.read();
    void reader.cancel();
    return new TextDecoder().decode(value);
  };

  test("the board's own page, and no agent, with a key or without", async () => {
    let asked = 0;
    const peers = new PeerLookup(async () => peersIn({}));
    const b = board(
      { [page("apple")]: () => html("<title>An apple</title>") },
      { gh: async () => title(++asked), board: { network: { port: 0, find: async () => ["127.0.0.1"], unnamed: true }, peers, names: new OwnNames(peers, async () => []) } }
    );
    await b.network!.ready;
    b.hub.setBoardUrl(b.base);
    const lan = b.network!.addresses()[0]!;
    const agent = { authorization: `Bearer ${b.access.add("agent", "ci").key}` };
    const person = { cookie: `board-${new URL(lan).port}=${b.access.add("person", "phone").key}` };

    // One with a key can say what it likes, and nobody is asked about it
    const post = (n: number, actionUrl: string) => b.http("POST", `${lan}/api/posts`, { agent: "ci", state: "done", message: `Out ${n}`, actionUrl }, agent);
    expect([(await post(1, page("apple"))).status, (await post(2, PULL)).status]).toEqual([201, 201]);
    await b.settled();
    expect([b.asked(), asked]).toEqual([[], 0]);

    await b.say(PULL);
    await b.settled();
    expect(asked).toBe(1);
    const routes = ["/api/state", "/api/posts?limit=20", "/api/events"];
    for (const route of routes) {
      expect([route, await said(`${b.base}${route}`)]).toEqual([route, expect.not.stringContaining("Buy them out")]);
      for (const headers of [agent, { ...agent, ...ON_PAGE, origin: lan }]) {
        const text = await said(`${lan}${route}`, headers);
        expect([route, text]).toEqual([route, expect.stringContaining("Out 1")]);
        expect(text).not.toContain("Buy them out");
        expect(text).not.toContain('"previews"');
      }
      expect([route, await said(`${b.base}${route}`, ON_PAGE)]).toEqual([route, expect.stringContaining("Buy them out 1")]);
      // Without https a phone at home doesn't say so itself. Its key does
      expect([route, await said(`${lan}${route}`, person)]).toEqual([route, expect.stringContaining("Buy them out 1")]);
    }
    for (const tool of ["board_read", "board_search"]) expect(await b.mcp(tool, { agent: "bob", query: "Out" }).catch(() => "")).not.toContain("Buy them out");
  });
});

test("a picture that never ends to read is given up on", async () => {
  const good = blank(1200, 600);
  expect((await shrink(good, { width: 100, as: "png" }))!.length).toBeGreaterThan(50);
  expect(await shrink(good, { width: 100, as: "png", maxMs: 1 })).toBeNull();
  expect(await shrink(new Uint8Array(100), { width: 100, as: "png" })).toBeNull();
  // Real ones have about ten layers
  expect([20, 21, 2_000].map((passes) => hasTooManyPasses(layered(16, 16, passes)))).toEqual([false, true, true]);
  // However they are kept apart
  for (const between of [[0xff, 0x01], [0xff, 0xff], [0xff, 0xd0], [0, 0, 0xff, 0]]) expect(hasTooManyPasses(layered(16, 16, 30, between))).toBe(true);
  expect(hasTooManyPasses(good)).toBe(false);
  expect(await shrink(layered(400, 200, 10), { width: 100, as: "png" })).not.toBeNull();
});

test("a preview's picture stays for as long as a post's", async () => {
  const b = board({
    [page("apple")]: () => html(`<title>A</title><meta property="og:image" content="/apple.png">`),
    "https://example.com/apple.png": async () => new Response(await picture(1200, 600)),
  });
  await b.say(page("apple"));
  await b.until(async () => (await b.preview(page("apple")))?.image);
  const day = 24 * 3_600_000;
  b.db.pruneOldImages(30, 24, new Date(Date.now() + 29 * day));
  expect((await b.preview(page("apple")))!.image).not.toBeNull();
  b.db.pruneOldImages(30, 24, new Date(Date.now() + 31 * day));
  expect(await b.preview(page("apple"))).toMatchObject({ title: "A", image: null });
});

test("a monitor's next post takes over the picture of its last one", async () => {
  const url = page("status");
  const b = board({ [url]: () => html("<title>Status</title>") });
  await b.say(url, { replaceKey: "status" });
  await b.until(() => b.preview(url));
  const next = await b.say(url, { replaceKey: "status" });
  expect((await b.preview(url))!.postId).toBe(next);
});

test("the database gets a table and nothing else", () => {
  const dbPath = tempDb();
  new BoardDb(dbPath).close();
  const raw = new Database(dbPath);
  const columns = (table: string) => (raw.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  expect(columns("link_previews")).toEqual(["url", "post_id", "posted_at", "found_at", "title", "state", "image_id", "own"]);
  // One without it, as an earlier version leaves it, gets it again
  raw.exec("DROP TABLE link_previews");
  raw.close();
  const db = new BoardDb(dbPath);
  expect(db.linkPreviews(["https://example.com/"])).toEqual({});
  db.close();
});

test("a board from before it was known whose repo it is keeps working, there and back", () => {
  const dbPath = tempDb();
  const url = "https://github.com/acme/shop/pull/212";
  const before = new BoardDb(dbPath);
  before.db.exec("ALTER TABLE link_previews DROP COLUMN own");
  // What that version writes, word for word
  const write = (db: BoardDb, title: string) => db.db.query("UPDATE link_previews SET found_at = ?2, title = ?3, state = ?4, image_id = ?5 WHERE url = ?1").run(url, new Date().toISOString(), title, "open", null);
  before.notePreview(url, "p");
  write(before, "Add limits");
  before.close();

  const now = new BoardDb(dbPath);
  expect(now.linkPreviews([url])[url]).toEqual({ postId: "p", title: "Add limits", state: "open", own: false, image: null });
  // The same title again, and yet it is news
  expect(now.savePreview(url, { title: "Add limits", state: "open", own: true })).toBe(true);
  expect(now.savePreview(url, { title: "Add limits", state: "open", own: true })).toBe(false);
  write(now, "Add more limits");
  expect(now.linkPreviews([url])[url]).toMatchObject({ title: "Add more limits", own: true });
  now.close();
});
