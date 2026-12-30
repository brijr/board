import { describe, expect, test } from "bun:test";
import { type Block, type Inline, readInline, readMarkdown, wordsOf } from "../src/shared/markdown";
import { firstLine, plainText } from "../src/shared/plain";

/** What was read, written so that a test can be: <b>bold</b>, and blocks one under the other. */
const inline = (parts: Inline[]): string =>
  parts
    .map((p) => {
      if (typeof p === "string") return p;
      if (p.kind === "break") return "<br>";
      if (p.kind === "code") return `<code>${p.text}</code>`;
      if (p.kind === "link") return `<a ${p.href}>${inline(p.inside)}</a>`;
      const tag = { strong: "b", em: "i", del: "s" }[p.kind];
      return `<${tag}>${inline(p.inside)}</${tag}>`;
    })
    .join("");

function outline(blocks: Block[], pad = ""): string[] {
  return blocks.flatMap((b): string[] => {
    const start = `${pad}${b.gap ? "~ " : ""}`;
    switch (b.kind) {
      case "text":
        return [start + inline(b.inside)];
      case "heading":
        return [`${start}h${b.level} ${inline(b.inside)}`];
      case "code":
        return [`${start}code ${JSON.stringify(b.text)}`];
      case "rule":
        return [`${start}rule`];
      case "quote":
        return [`${start}quote`, ...outline(b.blocks, `${pad}  `)];
      case "table":
        return [
          `${start}table ${b.align.map((a) => a ?? "-").join(" ")}`,
          ...[b.head, ...b.rows].map((row) => `${pad}  ${row.map(inline).join(" ¦ ")}`),
        ];
      case "list":
        return b.items.flatMap((it, i) => {
          const [first = "", ...rest] = outline(it.blocks, `${pad}  `);
          const box = it.checked === null ? "" : it.checked ? "[x] " : "[ ] ";
          return [`${i === 0 ? start : pad}${it.gap ? "~ " : ""}${b.ordered ? `${it.number}.` : "*"} ${box}${first.trim()}`, ...rest];
        });
    }
  });
}

const read = (...lines: string[]) => outline(readMarkdown(lines.join("\n")));
const line = (text: string) => inline(readInline(text));
/** Nothing in it means anything. */
const asWritten = (...texts: string[]) => texts.forEach((t) => expect(read(t)).toEqual([t]));

describe("within a line", () => {
  test("bold, italics, struck out and code, also in each other", () => {
    expect(line("**Root cause:** a *stale* key, _really_, ~~not~~ `x`")).toBe(
      "<b>Root cause:</b> a <i>stale</i> key, <i>really</i>, <s>not</s> <code>x</code>"
    );
    expect(line("**bold with *italics* and `code`**")).toBe("<b>bold with <i>italics</i> and <code>code</code></b>");
    expect(line("***both***")).toBe("<i><b>both</b></i>");
    expect(line("**bold *both***")).toBe("<b>bold <i>both</i></b>");
    expect(line("***both* bold**")).toBe("<b><i>both</i> bold</b>");
    expect(line("**Note:**text")).toBe("<b>Note:</b>text");
    expect(line("(*\"quoted\"*) and *(aside)*.")).toBe('(<i>"quoted"</i>) and <i>(aside)</i>.');
    expect(line("**重要**：明日")).toBe("<b>重要</b>：明日");
    expect(line("__Read this first__")).toBe("<b>Read this first</b>");
    expect(line("**over\ntwo lines**")).toBe("<b>over<br>two lines</b>");
  });

  test("ordinary writing stays as it is", () => {
    asWritten(
      "snake_case_names and _private_field",
      "__init__.py, __dirname and __tests__/a.ts",
      "path/_layout_/x and _foo_.ts and _call_(x)",
      "all *.ts and *.tsx files",
      "src/** and lib/**",
      "**/*.ts and src/**/x",
      "feat/* or fix/*",
      "2 * 3 * 4",
      "2*3*4 and 2**3**4",
      "f(*args, **kwargs)",
      "5* hotels, 4* hotels",
      "#447 and #448",
      "a | b in a sentence",
      "~/path and ~5 minutes, ~10 at most",
      "--flag and -f",
      "2026-12-30",
      "1.5 GB of logs",
      "3.2.1 is out",
      "- 5% against last week",
      "- $5 for shipping",
      ">90% done",
      ">=5 of them",
      "an array[0] and [brackets]",
      "[x] marks the spot",
      "a < b > c",
      "**not closed",
      "`not closed",
      "x ** y ** z"
    );
  });

  test("a backslash keeps a sign from meaning something, and is itself anywhere else", () => {
    expect(line("\\*not italics\\* and a \\| b, \\`x\\`, snake\\_case, \\[a\\](b)")).toBe("*not italics* and a | b, `x`, snake_case, [a](b)");
    expect(read("1\\. Not a list")).toEqual(["1. Not a list"]);
    expect(read("\\# Not a heading", "\\- Not a list", "\\> Not a quote")).toEqual(["# Not a heading<br>- Not a list<br>> Not a quote"]);
    asWritten("Press ⌘\\, then ⌘K", "\\\\server\\share", "C:\\Users\\me", "matches \\d+\\.ts and \\n", "ends with \\");
    expect(read("curl \\", "-X POST")).toEqual(["curl \\<br>-X POST"]);
  });

  test("code is left alone", () => {
    expect(line("`**a** [b](https://x.com) \\| c`")).toBe("<code>**a** [b](https://x.com) \\| c</code>");
    expect(line("`` a `b` c `` and `` ` ``")).toBe("<code>a `b` c</code> and <code>`</code>");
    expect(line("one ` two\nthree ` four")).toBe("one ` two<br>three ` four");
  });

  test("links lead where they did, and nowhere else", () => {
    expect(line("[Docs](https://example.com/a_(b)) and [T3](t3-thread://v2/a/b) or [it](t3code://threads/a/b)")).toBe(
      "<a https://example.com/a_(b)>Docs</a> and <a t3-thread://v2/a/b>T3</a> or <a t3code://threads/a/b>it</a>"
    );
    expect(line("[**Bold** `x`](https://a.com \"title\")")).toBe("<a https://a.com><b>Bold</b> <code>x</code></a>");
    expect(line("[BOARD.md](/home/me/BOARD.md) [b](file:///tmp/b.md)")).toBe("<code>BOARD.md</code> <code>b</code>");
    expect(line("[https://a.com](https://b.com)")).toBe("<a https://b.com>a.com</a>");
    expect(line("[a [b](https://b.com) c](https://c.com)")).toBe("[a <a https://b.com>b</a> c](<a https://c.com>c.com</a>)");
    for (const bad of ["[a](javascript:alert(1))", "[a](data:text/html,x)", "[a](docs/x.md)", "[a](vbscript:x)", "[](x)", "[a]()", "[a] (/x)"]) {
      expect(line(bad)).toBe(bad);
    }
  });

  test("an address in the text ends where the sentence goes on", () => {
    expect(line("See https://www.example.com/a. Or (https://b.com/c), **https://d.com/e**!")).toBe(
      "See <a https://www.example.com/a>example.com/a</a>. Or (<a https://b.com/c>b.com/c</a>), <b><a https://d.com/e>d.com/e</a></b>!"
    );
    expect(line("https://en.example.org/wiki/A_(b) https://a.com/x_y_z")).toBe(
      "<a https://en.example.org/wiki/A_(b)>en.example.org/wiki/A_(b)</a> <a https://a.com/x_y_z>a.com/x_y_z</a>"
    );
    expect(line("<https://a.com/b> [https://a.com] _https://a.com_ ~~https://a.com~~ https://")).toBe(
      "<a https://a.com/b>a.com/b</a> [<a https://a.com>a.com</a>] <i><a https://a.com>a.com</a></i> <s><a https://a.com>a.com</a></s> https://"
    );
  });

  test("a picture is only a link to it, and HTML is only text", () => {
    expect(line("![A chart](https://example.com/c.png) ![](https://example.com/d.png)")).toBe(
      "<a https://example.com/c.png>A chart</a> <a https://example.com/d.png>example.com/d.png</a>"
    );
    expect(line("![shot](/tmp/shot.png)")).toBe("<code>shot</code>");
    const html = '<img src=x onerror="alert(1)"><script>alert(1)</script><b>hi</b>';
    expect(readInline(html)).toEqual([html]);
    expect(line("one<br>two<br/>three")).toBe("one<br>two<br>three");
  });
});

describe("blocks", () => {
  test("headings, rules and text", () => {
    expect(read("# One", "text", "", "### Two ##", "more", "and more", "", "---", "", "C# is", "#hashtag", "## C#")).toEqual([
      "h1 One",
      "text",
      "~ h3 Two",
      "more<br>and more",
      "~ rule",
      "~ C# is<br>#hashtag",
      "h2 C#",
    ]);
    expect(read("a", "***", "b", "* * *", "c", "___", "d")).toEqual(["a", "rule", "b", "rule", "c", "rule", "d"]);
    // With nothing on one side it divides nothing
    expect(read("---", "a", "---", "---", "b", "", "---", "")).toEqual(["a", "rule", "b"]);
    expect(read("a", "-----", "b", "--")).toEqual(["a", "rule", "b<br>--"]);
  });

  test("lists in lists, however far in they are", () => {
    expect(read("- a", "  - b", "    - c", "  - d", "- e")).toEqual(["* a", "  * b", "    * c", "  * d", "* e"]);
    expect(read("1. a", "  - b", "    - c", "2. d", "   1. e", "   2. f")).toEqual(["1. a", "  * b", "    * c", "2. d", "  1. e", "  2. f"]);
    expect(read("- a", "\t- b", "\t\t- c", "• d", "* e")).toEqual(["* a", "  * b", "    * c", "* d", "* e"]);
    expect(read("Intro:", "  - a", "  - b", "Then")).toEqual(["Intro:", "* a", "* b", "Then"]);
  });

  test("what goes on in an item stays with it, and what is at the edge doesn't", () => {
    expect(read("- a", "  goes on", "", "  and on", "- b", "not in it")).toEqual(["* a<br>goes on", "  ~ and on", "* b", "not in it"]);
    expect(read("1. a", "", "2. b", "", "after")).toEqual(["1. a", "~ 2. b", "~ after"]);
  });

  test("numbers are the ones that were written", () => {
    expect(read("3. c", "4. d", "7) g")).toEqual(["3. c", "4. d", "7. g"]);
    expect(read("1. a", "1. b", "1. c")).toEqual(["1. a", "2. b", "3. c"]);
    expect(read("1. a", "", "text", "", "2. b")).toEqual(["1. a", "~ text", "~ 2. b"]);
  });

  test("a list of numbers is a list, and one on its own is a minus", () => {
    expect(read("- 5% fewer", "- 10% more")).toEqual(["* 5% fewer", "* 10% more"]);
    expect(read("Sales", "- 5% against last week", "", "Fine.")).toEqual(["Sales<br>- 5% against last week", "~ Fine."]);
  });

  test("checklists", () => {
    expect(read("- [ ] a", "- [x] b", "  - [X] c", "1. [ ] d")).toEqual(["* [ ] a", "* [x] b", "  * [x] c", "1. [ ] d"]);
    expect(read("- [x](https://a.com)")).toEqual(["* <a https://a.com>x</a>"]);
  });

  test("code, also in a list, and with no end", () => {
    expect(read("a", "```sh", "x  ", "", "  y", "```", "b")).toEqual(["a", 'code "x  \\n\\n  y"', "b"]);
    expect(read("1. Run", "   ```sh", "   bun test", "     --only", "   ```", "2. Done")).toEqual(["1. Run", '  code "bun test\\n  --only"', "2. Done"]);
    expect(read("- Run", "", "  ```", "- not an item", "", "# nor a heading", "  ```", "- Next")).toEqual([
      "* Run",
      '  ~ code "- not an item\\n\\n# nor a heading"',
      "* Next",
    ]);
    expect(read("~~~", "```", "~~~", "````", "```", "````")).toEqual(['code "```"', 'code "```"']);
    expect(read("```", "a", "- b")).toEqual(['code "a\\n- b"']);
    expect(read("```a``` b")).toEqual(["<code>a</code> b"]);
  });

  test("quotes, with anything in them", () => {
    expect(read("He said:", "> **One**", ">", "> - two", "> > three", "me")).toEqual(["He said:", "quote", "  <b>One</b>", "  ~ * two", "  quote", "    three", "me"]);
  });

  test("tables", () => {
    expect(
      read("Numbers:", "| Plan | Users | Price |", "|:---|---:|:-:|", "| **Free** | 1,200 | `$0` |", "| Pro | 80 |", "after")
    ).toEqual(["Numbers:", "table left right center", "  Plan ¦ Users ¦ Price", "  <b>Free</b> ¦ 1,200 ¦ <code>$0</code>", "  Pro ¦ 80", "after"]);
    expect(read("a | b", "--- | ---", "1 | 2", "", "x")).toEqual(["table - -", "  a ¦ b", "  1 ¦ 2", "~ x"]);
    // A | in code or with a backslash is not the end of a cell, and one too many loses nothing
    expect(read("| a | b |", "|---|---|", "| `x | y` | 1 |", "| p \\| q | 2 |", "| 1 | 2 | 3 |")).toEqual([
      "table - -",
      "  a ¦ b",
      "  <code>x | y</code> ¦ 1",
      "  p | q ¦ 2",
      "  1 ¦ 2 | 3",
    ]);
    expect(read("- Here:", "  | a | b |", "  |---|---|", "  | 1 | 2 |", "- Next")).toEqual(["* Here:", "  table - -", "    a ¦ b", "    1 ¦ 2", "* Next"]);
    expect(read("| only | bars |")).toEqual(["| only | bars |"]);
    expect(read("a | b", "---")).toEqual(["a | b"]);
  });

  test("Windows line ends and nothing at all", () => {
    expect(read("a\r\n- b\r\n- c")).toEqual(["a", "* b", "* c"]);
    expect(readMarkdown(" \n\n ")).toEqual([]);
  });
});

describe("one line of it", () => {
  test("says the words and none of the signs", () => {
    const text = [
      "## Release notes",
      "",
      "**Shipped** to [staging](https://example.com):",
      "",
      "- Passkeys",
      "  - on *every* phone",
      "- [x] ~~Old~~ sign-in",
      "",
      "> It works",
      "",
      "| Plan | Users |",
      "|------|------:|",
      "| Free | 1,200 |",
      "",
      "---",
      "`bun test` passes",
    ].join("\n");
    expect(plainText(text)).toBe(
      "Release notes. Shipped to staging: Passkeys. on every phone. Old sign-in. It works. Plan, Users. Free, 1,200. bun test passes"
    );
    expect(plainText("1. Sign in\n2. Tap **Agree**.\n\nThen wait")).toBe("1. Sign in. 2. Tap Agree. Then wait");
    expect(plainText("One line\nand another\n\nAnd more")).toBe("One line and another. And more");
    // What ends itself gets no second full stop, and a dot somebody typed is theirs
    expect(plainText("- Is it?\n- \"Yes.\"\n- (Or so…)\n- a · b")).toBe('Is it? "Yes." (Or so…) a · b');
    expect(plainText("```sh\nbun test\n```")).toBe("bun test");
  });

  test("leaves out pictures and the start of what was cut off", () => {
    expect(plainText("Look ![a chart](https://example.com/c.png) here ![x](att:1) ![cut of")).toBe("Look here");
    expect(plainText("**Root cause: a stale …")).toBe("Root cause: a stale …");
    expect(plainText("See https://example.com/a_b_c.")).toBe("See https://example.com/a_b_c.");
  });

  test("the first line that says something", () => {
    expect(firstLine("\n---\n- **One**\n- Two")).toBe("One");
    expect(firstLine("| a | b |\n|---|---|\n| 1 | 2 |")).toBe("a, b");
    expect(firstLine("![x](att:1)")).toBe("");
  });
});

describe("text made to be slow", () => {
  const SIZE = 15_000;
  const fill = (part: string) => part.repeat(Math.ceil(SIZE / part.length)).slice(0, SIZE);
  const nested = (mark: string, step: string) => {
    let text = "";
    for (let i = 0; text.length < SIZE; i++) text += `${step.repeat(i)}${mark}\n`;
    return text;
  };
  const texts: Record<string, string> = {
    ...Object.fromEntries(
      [
        "*", "_", "~", "`", "|", ">", "> ", "[", "]", "](", "![", "(", "\\", "#", "-", "- ", " ", "\t", "\n", "<", ".",
        "*a ", "a* ", "**a ", "*a_b ", "**a** ", "*a **b ", "a**b", "_a ", "~~a ", "` `` ", "`a\n", "[a", "[a]", "[a](", "[*a ", "[a](/b ",
        "[a](https://b", "[a](https://b ", "[a](https://b \"c ", "![a](", "https://", "https://a(", "https://a]", "http://a.", "<https://a", "<br", "<br ",
        "| a ", "|-", "|\n", "- a\n", "1. ", "1. a\n", "- [ ] ", "```\n", "~~~a\n", "# a #", "# ", "* * ", "\\|", "[Attached image", "![a\n",
      ].map((part) => [JSON.stringify(part), fill(part)])
    ),
    "ever deeper lists": nested("- a", "  "),
    "ever deeper quotes": nested("a", "> "),
    "italics in italics": `${"*a ".repeat(SIZE / 6)}${"b* ".repeat(SIZE / 6)}`,
    "links in links": `${"[a ".repeat(1000)}${"](https://b)".repeat(1000)}`,
    "a wide table": `|${"a|".repeat(3000)}\n|${"-|".repeat(3000)}\n${"|\n".repeat(1000)}`,
    "a long table": `|a|b|\n|-|-|\n${"|1|2|\n".repeat(2500)}`,
    "a table of ticks": `|a|b|\n|-|-|\n|${"`|".repeat(SIZE / 2)}`,
    "one long line": `# ${" ".repeat(SIZE)}#`,
    "dots and a letter": `https://a${".".repeat(SIZE)}a`,
  };

  const depthOf = (blocks: Block[]): number =>
    Math.max(0, ...blocks.map((b) => (b.kind === "quote" ? 1 + depthOf(b.blocks) : b.kind === "list" ? 1 + Math.max(...b.items.map((it) => depthOf(it.blocks))) : 0)));
  const spans = (parts: Inline[]): number => Math.max(0, ...parts.map((p) => (typeof p !== "string" && "inside" in p ? 1 + spans(p.inside) : 0)));

  test("is read in a moment, and never nests far", () => {
    for (const text of Object.values(texts)) [readMarkdown(text), plainText(text)];
    for (const [name, text] of Object.entries(texts)) {
      let quickest = Infinity;
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        const blocks = readMarkdown(text);
        plainText(text);
        quickest = Math.min(quickest, performance.now() - start);
        expect(depthOf(blocks)).toBeLessThanOrEqual(7);
      }
      expect({ name, slow: quickest > 60 && Math.round(quickest) }).toEqual({ name, slow: false });
      expect(spans(readInline(text))).toBeLessThanOrEqual(8);
    }
  });

  test("loses none of its words", () => {
    expect(wordsOf(readInline(fill("*a ")))).toBe(fill("*a "));
    expect(plainText(texts["ever deeper lists"]!).match(/a/g)!.length).toBe(texts["ever deeper lists"]!.match(/a/g)!.length);
  });
});
