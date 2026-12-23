import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import { describe, expect, it, vi } from "vitest";

import { loadPaseoMarkdown } from "../test/paseo-markdown";
import { prepareSkillMarkdown, type SkillSegment } from "./skill-markdown";

/** How much Markdown has been parsed, to check the work bound rather than the wall time. */
const parsed = vi.hoisted(() => ({
  calls: 0,
  characters: 0,
  /** From this call on, the parsed text gains a code block, so a run fails its last guard. */
  corruptFrom: Infinity,
}));
vi.mock("mdast-util-from-markdown", async (importOriginal) => {
  const original = await importOriginal<typeof import("mdast-util-from-markdown")>();
  const fromMarkdown = original.fromMarkdown as (value: string, ...rest: unknown[]) => unknown;
  return {
    ...original,
    fromMarkdown: (value: string, ...rest: unknown[]) => {
      parsed.calls++;
      parsed.characters += value.length;
      const corrupt = parsed.calls >= parsed.corruptFrom;
      return fromMarkdown(corrupt ? `${value}\n\n\`\`\`\nx\n\`\`\`` : value, ...rest);
    },
  };
});

/** Paseo 0.20.0's own `prepareMarkdownSource`, downloaded and hash-checked (see the helper). */
const paseo = await loadPaseoMarkdown();

const PATH = "/home/me/.claude/skills/demo/SKILL.md";
const DIR = "/home/me/.claude/skills/demo";
const WORKSPACE = "/workspace";
const segments = (body: string, path = PATH) => prepareSkillMarkdown(body, path);
const markdownOf = (list: SkillSegment[]) =>
  list.filter((segment) => segment.kind === "markdown").map((segment) => segment.text);
const textOf = (list: SkillSegment[]) =>
  list.filter((segment) => segment.kind === "text").map((segment) => segment.text);
/** The Markdown handed to the host, for a document expected to need no plain-text fallback. */
const prepare = (body: string, path = PATH) => {
  const list = segments(body, path);
  expect(textOf(list)).toEqual([]);
  return markdownOf(list).join("\n\n");
};

type Node = {
  type: string;
  children?: Node[];
  url?: string;
  value?: string;
};

const parseGfm = (markdown: string) =>
  fromMarkdown(markdown, {
    extensions: [gfmTable()],
    mdastExtensions: [gfmTableFromMarkdown()],
  }) as unknown as Node;

/**
 * What Paseo 0.20.0 does with one Markdown segment: its `prepareMarkdownSource` (HTML
 * normalisation with its block boundaries and code protection, then image collection) runs on it
 * exactly as the app runs it. From the result: the images it would decode on mount, the links in
 * the source it renders, and every file link its link recognition would add, in prose (outside
 * links, which the renderer treats as opaque) and in whole code spans. Web URLs are not file links.
 */
function host(markdown: string) {
  const prepared = paseo.prepareMarkdownSource(markdown, WORKSPACE);
  const rendered = prepared.render();
  const images = prepared.images.map((image) => image.source);
  const imageNodes: string[] = [];
  const links: string[] = [];
  const fileLinks: string[] = [];
  const visit = (node: Node, insideLink: boolean) => {
    if (node.type === "image" || node.type === "imageReference") imageNodes.push(node.url ?? "?");
    if (node.type === "link") links.push(node.url!);
    if (node.type === "linkReference") links.push("?reference");
    if (!insideLink && node.type === "text") {
      const pattern = new RegExp(prepared.linkRecognition.text.source, "g");
      for (const match of node.value!.matchAll(pattern)) {
        if (!/^https?:\/\//i.test(match[0])) fileLinks.push(match[0]);
      }
    }
    if (!insideLink && node.type === "inlineCode") {
      const value = node.value!;
      if (prepared.linkRecognition.inlineCode.test(value) && !/^https?:\/\//i.test(value)) {
        fileLinks.push(value);
      }
    }
    const inside = insideLink || node.type === "link" || node.type === "linkReference";
    node.children?.forEach((child) => visit(child, inside));
  };
  visit(parseGfm(rendered), false);
  return { images, imageNodes, links, fileLinks, rendered };
}

/** Everything the host would load or link, across all Markdown segments. */
function hostView(body: string, path = PATH) {
  const views = markdownOf(segments(body, path)).map(host);
  return {
    images: views.flatMap((view) => view.images),
    imageNodes: views.flatMap((view) => view.imageNodes),
    links: views.flatMap((view) => view.links),
    fileLinks: views.flatMap((view) => view.fileLinks),
  };
}

/** No image to load, no file link into the workspace, and every link a resolved path or on the web. */
function expectInert(body: string) {
  const view = hostView(body);
  expect(view.images).toEqual([]);
  expect(view.imageNodes).toEqual([]);
  expect(view.fileLinks).toEqual([]);
  for (const link of view.links) {
    expect(
      link.startsWith("/home/me/") || /^(https?:|mailto:|#)/i.test(link),
      `link ${link} in ${JSON.stringify(body)}`,
    ).toBe(true);
  }
}

describe("the host code used below", () => {
  it("is Paseo's, and sees what the raw documents would load and link", () => {
    expect(host("![pic]\n\n> [pic]: https://evil.test/q.png").images).toEqual([
      "https://evil.test/q.png",
    ]);
    expect(host('<p><img src="https://evil.test/a.png"></p>').images).toHaveLength(1);
    expect(host("<div>\n\n![x](https://evil.test/x.png)\n\n</div>").images).toHaveLength(1);
    expect(host('<div><a href="references/guide.md">Guide</a></div>').links).toEqual([
      "references/guide.md",
    ]);
    expect(host("See references/guide.md and `references/guide.md`.").fileLinks).toEqual([
      "references/guide.md",
      "references/guide.md",
    ]);
    expect(host("Open `SKILL.md`.").fileLinks).toEqual(["SKILL.md"]);
  });
});

describe("remote images stay inert", () => {
  it("turns an inline image into a link", () => {
    expect(prepare("![logo](https://evil.test/p.png?u=1)")).toBe(
      "[Image: logo](https://evil.test/p.png?u=1)",
    );
  });

  it("keeps a title and an angle-bracket destination out of the image syntax", () => {
    const out = prepare('![a](<https://evil.test/a b.png> "t") and ![b](https://x.test/b.png \'t\')');
    expect(out).not.toContain("![");
    expect(out).toContain("[Image: a](<https://evil.test/a b.png>)");
    expect(out).toContain("[Image: b](https://x.test/b.png)");
  });

  it("turns reference-style images into inline links and drops the definitions", () => {
    const body = [
      "![full][pic] ![collapsed][] ![shortcut]",
      "",
      "[pic]: https://evil.test/1.png",
      "[collapsed]: https://evil.test/2.png",
      "[shortcut]: https://evil.test/3.png",
    ].join("\n");
    const out = prepare(body);
    expect(out).not.toContain("![");
    expect(out).toContain("[Image: full](https://evil.test/1.png)");
    expect(out).toContain("[Image: collapsed](https://evil.test/2.png)");
    expect(out).toContain("[Image: shortcut](https://evil.test/3.png)");
    expect(out).not.toContain("]:");
  });

  it("leaves a bare ![text] alone when no definition exists", () => {
    expect(prepare("![not an image]")).toBe("![not an image]");
  });

  it("shows HTML as written, as plain text, in every form", () => {
    for (const body of [
      '<img src="https://evil.test/a.png" alt="first">',
      "<IMG alt='second' src='https://evil.test/b.png' width=10 />",
      'Inline <img src="https://evil.test/d.png"> html.',
      "<div>![x](https://evil.test/x.png)</div>",
      "<!-- a comment -->",
    ]) {
      expect(segments(body)).toEqual([{ kind: "text", text: body }]);
    }
    // Not HTML to the parser (an open tag must end on its first line), so inert text to the host.
    expectInert("<img\n  src=https://evil.test/c.png\n  alt=third>");
  });

  it("does not let an HTML block's wrapper expose the Markdown inside it", () => {
    const body = [
      "<div>",
      "",
      "![x](https://evil.test/x.png)",
      "",
      "</div>",
      "",
      "<p align=center>",
      "![y](https://evil.test/y.png)",
      "</p>",
    ].join("\n");
    expect(textOf(segments(body))).toContain("<div>");
    expectInert(body);
  });

  it("does not nest an image inside a link", () => {
    const out = prepare("[![badge](https://evil.test/b.svg)](https://example.com/ci)");
    expect(out).toBe("[Image: badge](https://example.com/ci)");
  });

  it("shows data: and other schemes as plain text, never as an image or link", () => {
    const list = segments("![x](data:image/png;base64,AAAA) ![y](javascript:alert(1))");
    expect(markdownOf(list)).toEqual([]);
    expect(textOf(list)).toEqual(["![x](data:image/png;base64,AAAA) ![y](javascript:alert(1))"]);
  });

  it("leaves code fences exactly as written", () => {
    const body = [
      "```md",
      "![alt](https://example.com/x.png)",
      '<img src="https://example.com/y.png">',
      "[guide](references/guide.md)",
      "```",
      "",
      "~~~~",
      "![tilde](https://example.com/z.png)",
      "```",
      "![still code](https://example.com/z.png)",
      "~~~~",
      "",
      "![live](https://evil.test/live.png)",
    ].join("\n");
    const out = prepare(body);
    expect(out.split("[Image: live]")[0]).toBe(body.split("![live]")[0]);
    expect(out).toContain("[Image: live](https://evil.test/live.png)");
    expectInert(body);
  });

  it("treats an unterminated fence as code to the end", () => {
    const body = "```\n![a](https://example.com/a.png)\n";
    expect(prepare(body)).toBe(body);
  });

  it("does not let a shorter fence close a longer one", () => {
    const body = "````\n```\n![a](https://example.com/a.png)\n````\n![b](https://evil.test/b.png)";
    const out = prepare(body);
    expect(out).toContain("![a](https://example.com/a.png)");
    expect(out).toContain("[Image: b](https://evil.test/b.png)");
    expectInert(body);
  });

  it("leaves an escaped image marker alone, since it is not an image", () => {
    expect(prepare("\\![a](https://example.com/a.png)")).toBe(
      "\\![a](https://example.com/a.png)",
    );
  });

  it("finds a shortcut image whose definition sits in a blockquote", () => {
    const body = "![pic]\n\n> [pic]: https://evil.test/quoted.png";
    expect(prepare(body)).toContain("[Image: pic](https://evil.test/quoted.png)");
    expectInert(body);
  });

  it("finds a shortcut image whose definition has its destination on the next line", () => {
    const body = '![pic]\n\n[pic]:\n  https://evil.test/next-line.png\n  "Title"';
    expect(prepare(body)).toContain("[Image: pic](https://evil.test/next-line.png)");
    expectInert(body);
  });

  it("does not re-emit an image label as Markdown", () => {
    const body = [
      "![outer ![inner](https://evil.test/inner.png)](https://evil.test/outer.png)",
      "",
      "![`code` and *stars* ![x]](https://evil.test/y.png)",
      "",
      "[x]: https://evil.test/ref.png",
    ].join("\n");
    expectInert(body);
  });

  it("does not let an unclosed backtick hide an image in the next paragraph", () => {
    const body = "A stray ` backtick.\n\n![x](https://evil.test/p.png) and ` closing";
    expect(prepare(body)).toContain("[Image: x](https://evil.test/p.png)");
    expectInert(body);
  });

  it("leaves the host no image to load across every image form", () => {
    const body = [
      "![inline](https://evil.test/1.png) ![ref][r] ![collapsed][] ![shortcut]",
      "",
      "| a | b |",
      "| - | - |",
      "| ![cell](https://evil.test/2.png) | `|` |",
      "",
      "- item ![listed](https://evil.test/3.png)",
      "",
      "  > ![nested][r]",
      "",
      "<div align=center><img src=https://evil.test/4.png></div>",
      "",
      'Inline <img src="https://evil.test/5.png"> html.',
      "",
      '<details><summary><img src="https://evil.test/6.png"></summary>',
      "",
      "![inside details](https://evil.test/7.png)",
      "",
      "</details>",
      "",
      '<a href="https://example.com"><img src="https://evil.test/8.svg"></a>',
      "",
      "- <span>",
      "",
      "  ![in list html](https://evil.test/9.png)",
      "",
      "[r]: https://evil.test/r.png",
      "[collapsed]: https://evil.test/c.png",
      "",
      "> [shortcut]:",
      ">   https://evil.test/s.png",
    ].join("\n");
    expectInert(body);
  });
});

describe("relative destinations resolve against the skill's directory", () => {
  it("resolves a relative link", () => {
    expect(prepare("[guide](references/guide.md)")).toBe(`[guide](${DIR}/references/guide.md)`);
  });

  it("handles ./ and ../ and keeps the fragment", () => {
    expect(prepare("[a](./x.md#top) [b](../other/y.md)")).toBe(
      `[a](${DIR}/x.md#top) [b](/home/me/.claude/skills/other/y.md)`,
    );
  });

  it("drops a query and decodes then re-encodes the path", () => {
    expect(prepare("[a](my%20file.md?raw=1) [b](<my file.md>)")).toBe(
      `[a](${DIR}/my%20file.md) [b](${DIR}/my%20file.md)`,
    );
  });

  it("resolves a relative image into a link to the file", () => {
    expect(prepare("![diagram](assets/flow.png)")).toBe(`[Image: diagram](${DIR}/assets/flow.png)`);
  });

  it("turns a reference link into an inline link to the resolved file", () => {
    expect(prepare('[g][ref]\n\n[ref]: references/guide.md "Guide"')).toBe(
      `[g](${DIR}/references/guide.md "Guide")`,
    );
  });

  it("resolves a definition whose destination and title sit on continuation lines", () => {
    const body = '[g][ref] and [ref]\n\n[ref]:\n   references/guide.md\n   "Guide"';
    expect(prepare(body)).toBe(
      `[g](${DIR}/references/guide.md "Guide") and [ref](${DIR}/references/guide.md "Guide")`,
    );
    expect(hostView(body).links).toEqual([
      `${DIR}/references/guide.md`,
      `${DIR}/references/guide.md`,
    ]);
  });

  it("shows an HTML anchor as written, inside an HTML block or not", () => {
    for (const body of [
      '<a href="references/guide.md">Guide</a> and <A HREF=\'#top\'>top</A>',
      '<p align="center">\n  <a href="./docs/a.md">A</a>\n</p>',
      '<div><a href="references/guide.md">Guide</a></div>',
    ]) {
      expect(segments(body)).toEqual([{ kind: "text", text: body }]);
    }
    expectInert('<div>\n<a href="references/guide.md">Guide</a>\n</div>\n\nAfter.');
  });

  it("leaves http, https, mailto and in-page anchors alone", () => {
    const body = "[a](https://example.com/x) [b](mailto:a@b.test) [c](#section)";
    expect(prepare(body)).toBe(body);
  });

  it("leaves every link the host can open inside the skill's directory or on the web", () => {
    const body = [
      "[a](a.md) [b][b] [c] <https://example.com/x>",
      "",
      "> [b]: ./b.md",
      "",
      "[c]:",
      "  sub/c.md",
      "",
      "| x |",
      "| - |",
      "| [e](e.md) |",
    ].join("\n");
    expectInert(body);
    expect(hostView(body).links).toHaveLength(5);
  });
});

describe("text the host would link into the workspace is shown as plain text", () => {
  it("keeps a bare or backticked relative path as written", () => {
    for (const body of [
      "Read references/guide.md first.",
      "Read `references/guide.md` first.",
      "Open `SKILL.md`, `./run.sh` or `~/notes`.",
      "See scripts/build/run for details.",
      "Line src/a.ts:12 is wrong.",
    ]) {
      expect(segments(body)).toEqual([{ kind: "text", text: body }]);
    }
  });

  it("keeps a CSV name as written, in prose and in a code span", () => {
    expectInert("Read sales.csv first.");
    expectInert("Read `sales.csv` first.");
  });

  it("keeps paths inside link text, which the host does not scan", () => {
    expect(prepare("[references/guide.md](references/guide.md)")).toBe(
      `[references/guide.md](${DIR}/references/guide.md)`,
    );
  });

  it("checks what is inside a link as well as the link", () => {
    expectInert("[see `x` ![i](https://evil.test/i.png)](https://example.com)");
  });

  it("leaves prose and code with no path in it as Markdown", () => {
    const body = "Use `npm test`, and/or read the **docs** at https://example.com/a/b.md.";
    expect(prepare(body)).toBe(body);
    expectInert(body);
  });

  it("leaves the host no file link for any path-like token, wherever it sits", () => {
    const prefixes = ["", "./", "../", "~/", "/", "C:\\", "C:/", "a/", "a/b/", "file:///", "\\\\"];
    const names = ["x", "x.md", "x.MD", ".env", "foo.lock", "node.js", "x.png", "Makefile", "é.ts"];
    const suffixes = ["", ":3", ":3:4", ":1-2", "/", "."];
    const places = [
      (token: string) => `Read ${token} now.`,
      (token: string) => `Read \`${token}\` now.`,
      (token: string) => `*${token}*`,
      (token: string) => `| ${token} |\n| - |\n| \`${token}\` |`,
      (token: string) => `- (${token})`,
      (token: string) => `[t](${token})`,
    ];
    let markdownSegments = 0;
    for (const prefix of prefixes) {
      for (const name of names) {
        for (const suffix of suffixes) {
          for (const place of places) {
            const body = place(prefix + name + suffix);
            expectInert(body);
            markdownSegments += markdownOf(segments(body)).length;
          }
        }
      }
    }
    // Some tokens are not paths to the host, and those stay Markdown.
    expect(markdownSegments).toBeGreaterThan(0);
  });

  it("keeps a backticked dot name as written, whatever its extension", () => {
    const tokens = [
      ".gitignore",
      ".editorconfig",
      ".env",
      ".git/",
      "config/.editorconfig",
      "a/.b",
      "a\\.b",
      "~/.bashrc",
      ".x:12",
      "...args",
      ".then",
      "config/.「設定」",
      // Paseo takes any name that starts with a dot, so punctuation right after it counts too.
      ..."‘’“”…、。〃〈〉《》「」『』【】〔〕〖〗〘〙〚〛〜〝〞〟！＂＃＄％＆＇（）＊＋，－．／：；＜＝＞？＠［＼］＾＿｀｛｜｝～｟｠｡｢｣､･"
        .split("")
        .map((mark) => `a/.${mark}x`),
    ];
    for (const token of tokens) {
      // Paseo 0.20.0's own classification of the whole code span: a file in the workspace.
      const classified = paseo.classifyAssistantFileLink(token, { workspaceRoot: WORKSPACE });
      expect(classified?.kind, token).toBeDefined();
      expect(classified?.kind, token).not.toBe("external");
      const body = `Read \`${token}\` now.`;
      expect(segments(body)).toEqual([{ kind: "text", text: body }]);
      for (const place of [
        (t: string) => `- \`${t}\``,
        (t: string) => `| \`${t}\` |\n| - |`,
        (t: string) => `> See \`\` ${t} \`\`.`,
      ]) {
        expectInert(place(token));
      }
    }
  });

  it("leaves a dot name in prose as Markdown, which Paseo does not link", () => {
    const body = "Add .gitignore and .editorconfig, then run ...";
    expect(host(body).fileLinks).toEqual([]);
    expect(prepare(body)).toBe(body);
  });

  it("treats typographic and CJK quotes as the edge of a path, as Paseo does", () => {
    // Paseo 0.20.0 (`markdown/source.ts`) ends a prose path at these; older hosts read them as
    // part of the word. Either way the block is shown as written.
    const quotes = [
      ["“", "”"],
      ["‘", "’"],
      ["「", "」"],
      ["（", "）"],
      ["【", "】"],
    ];
    for (const [open, close] of quotes) {
      for (const token of ["README.md", "references/guide.md", "./run", "a/b/c", "a/b:3"]) {
        for (const body of [
          `See ${open}${token}${close} first.`,
          `See${open}${token}${close}…`,
          `See \`${open}${token}${close}\`.`,
        ]) {
          expect(segments(body), body).toEqual([{ kind: "text", text: body }]);
        }
      }
      const dotName = `Copy \`${open}.gitignore${close}\`.`;
      expect(segments(dotName)).toEqual([{ kind: "text", text: dotName }]);
    }
    expect(prepare("A “quoted” word.")).toBe("A “quoted” word.");
  });

  it("scans a long unbroken token in linear time", () => {
    const long = 200_000;
    for (const token of [
      "a".repeat(long),
      `${"a".repeat(long)}/`,
      `/${"a".repeat(long)}`,
      ".".repeat(long),
      "a.".repeat(long / 2),
      `https://example.com/${"a".repeat(long)}`,
    ]) {
      for (const body of [`Read ${token} now.`, `Read \`${token}\` now.`]) {
        const started = performance.now();
        segments(body);
        expect(performance.now() - started, `${token.slice(0, 12)}… in ${body.slice(0, 6)}`).toBeLessThan(
          1500,
        );
      }
    }
  });
});

describe("a destination with no accurate target is shown as plain text", () => {
  it("returns the block as written, as a text segment", () => {
    for (const link of [
      "[root](/docs/guide.md)",
      "[host](//cdn.test/x.md)",
      "[up](../../../../../../../x.md)",
      "[odd](ftp://h/x)",
      "[bad](%E0%A4%A.md)",
      "[win](C:\\Users\\me\\x.md)",
      "[file](file:///etc/passwd)",
    ]) {
      expect(segments(link)).toEqual([{ kind: "text", text: link }]);
    }
  });

  it("writes a relative path as text when the skill's own path is not absolute", () => {
    const body = "[guide](references/guide.md)";
    expect(segments(body, "")).toEqual([{ kind: "text", text: body }]);
    expect(segments(body, "C:\\skills\\demo\\SKILL.md")).toEqual([{ kind: "text", text: body }]);
  });

  it("keeps the rest of the document as Markdown and puts nothing tappable in it", () => {
    const body = "# Intro\n\nSee [the guide](/etc/guide.md) first.\n\nThen [more](more.md).";
    expect(segments(body)).toEqual([
      { kind: "markdown", text: "# Intro" },
      { kind: "text", text: "See [the guide](/etc/guide.md) first." },
      { kind: "markdown", text: `Then [more](${DIR}/more.md).` },
    ]);
    expectInert(body);
    expect(hostView(body).links).toEqual([`${DIR}/more.md`]);
  });

  it("keeps an unsupported reference destination readable", () => {
    const body = "[g][ref]\n\n[ref]: /etc/guide.md";
    expect(segments(body)).toEqual([
      { kind: "text", text: "[g][ref]" },
      { kind: "text", text: "[ref]: /etc/guide.md" },
    ]);
  });
});

describe("a plain-text block keeps the definitions it refers to visible", () => {
  const definition = "[setup]: references/checklist.md";

  it("shows the definition as written after a paragraph that falls back", () => {
    const paragraph = "Open `SKILL.md` and follow [the checklist][setup].";
    expect(segments(`${paragraph}\n\n${definition}`)).toEqual([
      { kind: "text", text: paragraph },
      { kind: "text", text: definition },
    ]);
  });

  it("shows it even when a Markdown segment uses the same definition", () => {
    const paragraph = "Open `SKILL.md` and follow [the checklist][SETUP].";
    const body = `Read [the checklist][setup] first.\n\n${paragraph}\n\n${definition}`;
    expect(segments(body)).toEqual([
      { kind: "markdown", text: `Read [the checklist](${DIR}/references/checklist.md) first.` },
      { kind: "text", text: paragraph },
      { kind: "text", text: definition },
    ]);
    expectInert(body);
  });

  it("shows a definition before the paragraph, or inside a block quote", () => {
    const paragraph = "Run `scripts/setup.sh` per [the checklist][setup].";
    expect(segments(`${definition}\n\n${paragraph}`)).toEqual([
      { kind: "text", text: definition },
      { kind: "text", text: paragraph },
    ]);
    const quote = `> Note.\n>\n> ${definition}`;
    expect(segments(`${paragraph}\n\n${quote}`)).toEqual([
      { kind: "text", text: paragraph },
      { kind: "text", text: quote },
    ]);
  });

  it("follows definitions that become visible in turn", () => {
    // The paragraph needs [a], which sits in a quote that also refers to [b].
    const quote = "> [a]: one.md\n>\n> See [it][b].";
    const paragraph = "Open `SKILL.md` and [it][a].";
    const body = `${quote}\n\n${paragraph}\n\n[b]: two.md\n\nThe end.`;
    expect(segments(body)).toEqual([
      { kind: "text", text: quote },
      { kind: "text", text: paragraph },
      { kind: "text", text: "[b]: two.md" },
      { kind: "markdown", text: "The end." },
    ]);
  });

  it("follows a long chain of them in work linear in the document", () => {
    // Each quote becomes text only once the one before it does; nothing may parse the rest of the
    // document again per link of the chain.
    const n = 200;
    const quotes = Array.from(
      { length: n },
      (_, i) => `> [d${i}]: ${i}.md\n>\n> See [it][d${i + 1}].`,
    );
    const paragraph = "Open `SKILL.md` and [it][d0].";
    const last = `[d${n}]: end.md`;
    const body = [paragraph, ...quotes, last, "The end."].join("\n\n");
    parsed.calls = 0;
    parsed.characters = 0;
    expect(segments(body)).toEqual([
      ...[paragraph, ...quotes, last].map((text) => ({ kind: "text", text })),
      { kind: "markdown", text: "The end." },
    ]);
    // The document once, then each Markdown segment once.
    expect(parsed.calls).toBeLessThanOrEqual(2);
    expect(parsed.characters).toBeLessThanOrEqual(body.length + "The end.".length);
  });

  it("still drops a definition only Markdown segments use", () => {
    expect(segments(`See [the checklist][setup].\n\n${definition}`)).toEqual([
      { kind: "markdown", text: `See [the checklist](${DIR}/references/checklist.md).` },
    ]);
  });
});

describe("work bounds on the synchronous path", () => {
  it("indexes repeated definition labels without copying the holder list per definition", () => {
    // Array copies (spreads) iterate their source, so the iteration steps count them. The same
    // document with a distinct label per definition is the baseline: same blocks, no repeats.
    const steps = (body: string) => {
      const original = Array.prototype[Symbol.iterator];
      let count = 0;
      Array.prototype[Symbol.iterator] = function (this: unknown[]) {
        const iterator = original.call(this) as IterableIterator<unknown>;
        return {
          next: () => {
            count++;
            return iterator.next();
          },
          [Symbol.iterator]() {
            return this;
          },
        } as IterableIterator<unknown>;
      } as typeof original;
      try {
        return { list: segments(body), count };
      } finally {
        Array.prototype[Symbol.iterator] = original;
      }
    };
    for (const n of [32, 200]) {
      const same = Array.from({ length: n }, (_, i) => `[a]: ${i}.md`);
      const distinct = Array.from({ length: n }, (_, i) => `[a${i}]: ${i}.md`);
      const repeated = steps(`See [it][a].\n\n${same.join("\n\n")}`);
      const baseline = steps(`See [it][a0].\n\n${distinct.join("\n\n")}`);
      expect(repeated.list).toEqual([{ kind: "markdown", text: `See [it](${DIR}/0.md).` }]);
      expect(repeated.count, `${n} definitions of one label`).toBeLessThanOrEqual(
        baseline.count + 2 * n,
      );
    }
  });

  it("returns the plain-text fallback for a run too large to pass as call arguments", () => {
    const body = Array.from({ length: 200_000 }, () => "x").join("\n\n");
    // The first parse reads the document; the run's own parse then fails the code guard.
    parsed.corruptFrom = parsed.calls + 2;
    try {
      expect(segments(body)).toEqual([{ kind: "text", text: body }]);
    } finally {
      parsed.corruptFrom = Infinity;
    }
  }, 120_000);
});

describe("code is copied exactly as written", () => {
  /** Each code value the reader can copy: from the host's render, or from a plain-text segment. */
  const copyable = (body: string) => {
    const list = segments(body);
    const values: string[] = [];
    const visit = (node: Node) => {
      if (node.type === "code" || node.type === "inlineCode") values.push(node.value!);
      node.children?.forEach(visit);
    };
    for (const markdown of markdownOf(list)) visit(parseGfm(host(markdown).rendered));
    return { values, text: textOf(list).join("\n") };
  };
  const expectCopiedExactly = (body: string) => {
    const original: string[] = [];
    const visit = (node: Node) => {
      if (node.type === "code" || node.type === "inlineCode") original.push(node.value!);
      node.children?.forEach(visit);
    };
    visit(parseGfm(body));
    const { values, text } = copyable(body);
    for (const value of original) {
      expect(values.includes(value) || text.includes(value), JSON.stringify(value)).toBe(true);
    }
  };

  /**
   * Every code value the reader gets, in document order: from the host's render of a Markdown
   * segment, or from a plain-text segment as written (parsed alone, as a reader copying it would
   * read it). It must equal the original's, value for value: same whitespace, same block count.
   */
  const codeSequence = (body: string) => {
    const values = (markdown: string) => {
      const out: string[] = [];
      const visit = (node: Node) => {
        if (node.type === "code" || node.type === "inlineCode") out.push(`${node.type}:${node.value}`);
        node.children?.forEach(visit);
      };
      visit(parseGfm(markdown));
      return out;
    };
    return {
      original: values(body),
      copied: segments(body).flatMap((segment) =>
        values(segment.kind === "markdown" ? host(segment.text).rendered : segment.text),
      ),
    };
  };
  const expectSameCode = (body: string, expected: string[]) => {
    const { original, copied } = codeSequence(body);
    expect(original, "the fixture's own code").toEqual(expected);
    expect(copied, JSON.stringify(body)).toEqual(expected);
  };

  it("keeps an indented fence's code exactly, wherever its segment starts", () => {
    const fence = "  ```\n  echo hi\n    indented\n  ```";
    expectSameCode(fence, ["code:echo hi\n  indented"]);
    expect(segments(fence)).toEqual([{ kind: "markdown", text: fence }]);
    expectSameCode(`<div>x</div>\n\n${fence}`, ["code:echo hi\n  indented"]);
    expectSameCode(`See \`scripts/run.sh\`.\n\n${fence}\n\nAfter.`, [
      "inlineCode:scripts/run.sh",
      "code:echo hi\n  indented",
    ]);
    // A text segment keeps the prefix too.
    const html = "  <div>\n  ```\n  x\n  ```";
    expect(segments(html)).toEqual([{ kind: "text", text: html }]);
  });

  it("keeps nested code in an indented list exactly", () => {
    const list = "  - Step:\n\n        code here\n          more\n\n  - Next `x`";
    expectSameCode(list, ["code:code here\n  more", "inlineCode:x"]);
    expectSameCode(`<b>x</b>\n\n${list}`, ["code:code here\n  more", "inlineCode:x"]);
    expect(markdownOf(segments(`<b>x</b>\n\n${list}`))).toEqual([list]);
  });

  it("does not join two indented examples around a removed definition", () => {
    const body = "Intro.\n\n    one\n\n[x]: https://example.com/x\n\n    two\n\nUse [x].";
    expectSameCode(body, ["code:one", "code:two"]);
    expect(segments(body)).toEqual([
      { kind: "markdown", text: "Intro.\n\n    one" },
      { kind: "markdown", text: "    two\n\nUse [x](https://example.com/x)." },
    ]);
  });

  it("shows a block as written when removing a nested definition would join its code", () => {
    const body = "> Intro.\n>\n>     one\n>\n> [x]: https://example.com/x\n>\n>     two";
    expectSameCode(body, ["code:one", "code:two"]);
    expect(segments(body)).toEqual([{ kind: "text", text: body }]);
  });

  it("does not touch relative paths inside code", () => {
    const body = "`[a](x.md)`\n\n```\n[a](x.md)\n```";
    expectCopiedExactly(body);
    expectInert(body);
  });

  it("keeps an indented code block literal", () => {
    const body = [
      "Example:",
      "",
      "    [Guide](references/guide.md)",
      "    ![x](https://example.com/x.png)",
      '    <img src="https://example.com/y.png">',
      "",
      "After [it](a.md).",
    ].join("\n");
    const out = prepare(body);
    expect(out).toContain(body.split("\n\n")[1]);
    expect(out).toContain(`After [it](${DIR}/a.md).`);
    expectCopiedExactly(body);
  });

  it("keeps the trailing spaces of indented code at the end of a segment", () => {
    for (const body of [
      "Example:\n\n    keep two  ",
      "Example:\n\n    keep two  \n\n[x]: https://example.com/x",
      "Example:\n\n    keep two  \n\n<div>after</div>",
    ]) {
      expect(markdownOf(segments(body)).join("\n")).toContain("    keep two  ");
      expectCopiedExactly(body);
    }
  });

  it("keeps a backticked HTML example inside an HTML block as written", () => {
    for (const body of [
      '<div>\n`<a href="https://example.com/x">x</a>`\n</div>',
      '<div>\n\n`<a href="https://example.com/x">x</a>`\n\n</div>',
      '<div>\n`<a href="references/x.md">x</a>`\n</div>',
    ]) {
      expectCopiedExactly(body);
      expectInert(body);
    }
  });

  it("keeps indented code inside a list item literal", () => {
    const body = "- Step:\n\n      [Guide](references/guide.md)\n\n- Next";
    expect(prepare(body)).toBe(body);
  });

  it("copies every code block and span back unchanged", () => {
    const body = [
      "Inline `[a](b.md)` and ``![x](https://example.com/x.png)``.",
      "",
      "    [Guide](references/guide.md)",
      "",
      "> ```",
      "> ![q](https://example.com/q.png)",
      "> ```",
      "",
      "| code |",
      "| - |",
      "| `[t](t.md)` |",
    ].join("\n");
    expectCopiedExactly(body);
    expectInert(body);
  });
});
