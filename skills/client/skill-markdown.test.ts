import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import { decodeString } from "micromark-util-decode-string";
import { describe, expect, it } from "vitest";

import { prepareSkillMarkdown, type SkillSegment } from "./skill-markdown";

const PATH = "/home/me/.claude/skills/demo/SKILL.md";
const DIR = "/home/me/.claude/skills/demo";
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
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: Node[];
  url?: string;
  alt?: string | null;
  identifier?: string;
  value?: string;
};

/**
 * What Paseo 0.13.0 does with Markdown before drawing it, reduced to what matters here, so these
 * tests check the host's reading rather than this plugin's own. From the app's
 * `components/markdown/html.ts`: HTML nodes found by the parser have `<img>` turned into a Markdown
 * image and `<a href>` into a Markdown link. From `components/markdown/source.ts`: the result is
 * parsed with GFM tables, definitions are collected across the whole tree, and every image and
 * reference image with a definition goes on the list of images it decodes on mount. Links and
 * inline code are what a reader could tap.
 */
function host(markdown: string) {
  const TAG = /(?<!\\)(?:<!--[\s\S]*?-->|<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^>]*)?\s*\/?>)/gi;
  const attr = (tag: string, name: string) => {
    const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(
      tag,
    );
    return match ? decodeString(match[1] ?? match[2] ?? match[3] ?? "") : undefined;
  };
  const ranges: { start: number; end: number }[] = [];
  const findHtml = (node: Node) => {
    if (node.type === "html") ranges.push({ start: node.position!.start.offset!, end: node.position!.end.offset! });
    else node.children?.forEach(findHtml);
  };
  findHtml(fromMarkdown(markdown) as unknown as Node);
  const anchors: (string | undefined)[] = [];
  let source = "";
  let cursor = 0;
  for (const range of ranges) {
    source += markdown.slice(cursor, range.start);
    source += markdown.slice(range.start, range.end).replace(TAG, (tag) => {
      if (tag.startsWith("<!--")) return "";
      const name = /^<\/?([\w-]+)/.exec(tag)![1].toLowerCase();
      if (name === "img" && !tag.startsWith("</")) {
        const src = attr(tag, "src");
        return src === undefined ? (attr(tag, "alt") ?? "") : `![${attr(tag, "alt") ?? ""}](<${src}>)`;
      }
      if (name === "a" && tag.startsWith("</")) {
        const href = anchors.pop();
        return href === undefined ? "" : `](<${href}>)`;
      }
      if (name === "a") {
        const href = attr(tag, "href");
        anchors.push(href);
        return href === undefined ? "" : "[";
      }
      return "";
    });
    cursor = range.end;
  }
  source += markdown.slice(cursor);

  const tree = fromMarkdown(source, {
    extensions: [gfmTable()],
    mdastExtensions: [gfmTableFromMarkdown()],
  }) as unknown as Node;
  const definitions = new Map<string, Node>();
  const collect = (node: Node) => {
    if (node.type === "definition" && !definitions.has(node.identifier!)) {
      definitions.set(node.identifier!, node);
    }
    node.children?.forEach(collect);
  };
  collect(tree);
  const images: string[] = [];
  const links: string[] = [];
  const inlineCode: string[] = [];
  const visit = (node: Node) => {
    const target = node.type.endsWith("Reference") ? definitions.get(node.identifier!) : node;
    if ((node.type === "image" || node.type === "imageReference") && target) {
      images.push(target.url!);
    }
    if ((node.type === "link" || node.type === "linkReference") && target) links.push(target.url!);
    if (node.type === "inlineCode") inlineCode.push(node.value!);
    node.children?.forEach(visit);
  };
  visit(tree);
  return { images, links, inlineCode };
}

/** Everything the host would load or let a reader tap, across all Markdown segments. */
function hostView(body: string, path = PATH) {
  const views = markdownOf(segments(body, path)).map(host);
  return {
    images: views.flatMap((view) => view.images),
    links: views.flatMap((view) => view.links),
    inlineCode: views.flatMap((view) => view.inlineCode),
  };
}

describe("the host model used below", () => {
  it("sees the images and links that the raw documents would load and open", () => {
    expect(host("![pic]\n\n> [pic]: https://evil.test/q.png").images).toEqual([
      "https://evil.test/q.png",
    ]);
    expect(host('![pic]\n\n[pic]:\n  https://evil.test/n.png\n  "t"').images).toHaveLength(1);
    expect(host('<p><img src="https://evil.test/a.png"></p>').images).toHaveLength(1);
    expect(host('<a href="references/guide.md">Guide</a>').links).toEqual([
      "references/guide.md",
    ]);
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

  it("turns HTML <img> into a link in every attribute style", () => {
    const out = prepare(
      [
        '<img src="https://evil.test/a.png" alt="first">',
        "<IMG alt='second' src='https://evil.test/b.png' width=10 />",
        "<img\n  src=https://evil.test/c.png\n  alt=third>",
        '<img src="https://evil.test/d.png">',
      ].join("\n"),
    );
    expect(out).not.toMatch(/<img/i);
    expect(out).toContain("[Image: first](https://evil.test/a.png)");
    expect(out).toContain("[Image: second](https://evil.test/b.png)");
    expect(out).toContain("[Image: third](https://evil.test/c.png)");
    expect(out).toContain("[Image: image](https://evil.test/d.png)");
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

  it("leaves code fences and inline code exactly as written", () => {
    const body = [
      "Use `![alt](https://example.com/x.png)` for images.",
      "",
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
  });

  it("treats an unterminated fence as code to the end", () => {
    const body = "```\n![a](https://example.com/a.png)\n";
    expect(prepare(body)).toBe(body.trimEnd());
  });

  it("does not let a shorter fence close a longer one", () => {
    const body = "````\n```\n![a](https://example.com/a.png)\n````\n![b](https://evil.test/b.png)";
    const out = prepare(body);
    expect(out).toContain("![a](https://example.com/a.png)");
    expect(out).toContain("[Image: b](https://evil.test/b.png)");
  });

  it("leaves an escaped image marker alone, since it is not an image", () => {
    expect(prepare("\\![a](https://example.com/a.png)")).toBe(
      "\\![a](https://example.com/a.png)",
    );
  });

  it("finds a shortcut image whose definition sits in a blockquote", () => {
    const body = "![pic]\n\n> [pic]: https://evil.test/quoted.png";
    expect(prepare(body)).toContain("[Image: pic](https://evil.test/quoted.png)");
    expect(hostView(body).images).toEqual([]);
  });

  it("finds a shortcut image whose definition has its destination on the next line", () => {
    const body = '![pic]\n\n[pic]:\n  https://evil.test/next-line.png\n  "Title"';
    expect(prepare(body)).toContain("[Image: pic](https://evil.test/next-line.png)");
    expect(hostView(body).images).toEqual([]);
  });

  it("does not re-emit an image label as Markdown", () => {
    const body = [
      "![outer ![inner](https://evil.test/inner.png)](https://evil.test/outer.png)",
      "",
      '<img alt="![alt](https://evil.test/alt.png)">',
      "",
      '<img alt="![alt](https://evil.test/alt2.png)" src="https://example.com/x.png">',
      "",
      "![`code` and *stars* ![x]](https://evil.test/y.png)",
      "",
      "[x]: https://evil.test/ref.png",
    ].join("\n");
    expect(hostView(body).images).toEqual([]);
  });

  it("does not let an unclosed backtick hide an image in the next paragraph", () => {
    const body = "A stray ` backtick.\n\n![x](https://evil.test/p.png) and ` closing";
    expect(prepare(body)).toContain("[Image: x](https://evil.test/p.png)");
    expect(hostView(body).images).toEqual([]);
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
      "[r]: https://evil.test/r.png",
      "[collapsed]: https://evil.test/c.png",
      "",
      "> [shortcut]:",
      ">   https://evil.test/s.png",
    ].join("\n");
    expect(hostView(body).images).toEqual([]);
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
    expect(prepare('<img src="assets/flow.png" alt="d">')).toBe(
      `[Image: d](${DIR}/assets/flow.png)`,
    );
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

  it("resolves an HTML anchor's destination", () => {
    const body = '<a href="references/guide.md">Guide</a> and <A HREF=\'#top\'>top</A>';
    expect(prepare(body)).toBe(
      `<a href="${DIR}/references/guide.md">Guide</a> and <a href="#top">top</A>`,
    );
    expect(hostView(body).links).toEqual([`${DIR}/references/guide.md`, "#top"]);
  });

  it("resolves an HTML anchor in a block of HTML", () => {
    const body = '<p align="center">\n  <a href="./docs/a.md">A</a>\n</p>';
    expect(hostView(body).links).toEqual([`${DIR}/docs/a.md`]);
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
      '<a href="d.md">d</a>',
      "",
      "| x |",
      "| - |",
      "| [e](e.md) |",
    ].join("\n");
    for (const link of hostView(body).links) {
      expect(link.startsWith(`${DIR}/`) || link.startsWith("https://")).toBe(true);
    }
    expect(hostView(body).links).toHaveLength(6);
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
      '<a href="/etc/passwd">passwd</a>',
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
    const list = segments(body);
    expect(list).toEqual([
      { kind: "markdown", text: "# Intro" },
      { kind: "text", text: "See [the guide](/etc/guide.md) first." },
      { kind: "markdown", text: `Then [more](${DIR}/more.md).` },
    ]);
    const view = hostView(body);
    expect(view.inlineCode).toEqual([]);
    expect(view.links).toEqual([`${DIR}/more.md`]);
  });

  it("never wraps a rejected path in inline code the host would link", () => {
    const body = [
      "[posix](/etc/hosts.md) [win](C:/x/y.md) [url](file:///tmp/a.md) [up](../../../../../../z.md)",
      "",
      "![pic](/abs/pic.png)",
    ].join("\n");
    const view = hostView(body);
    expect(view.inlineCode).toEqual([]);
    expect(view.links).toEqual([]);
    expect(textOf(segments(body)).join("\n")).toContain("/etc/hosts.md");
  });

  it("keeps an unsupported reference destination readable", () => {
    const body = "[g][ref]\n\n[ref]: /etc/guide.md";
    expect(segments(body)).toEqual([
      { kind: "text", text: "[g][ref]" },
      { kind: "text", text: "[ref]: /etc/guide.md" },
    ]);
  });
});

describe("code is copied exactly as written", () => {
  it("does not touch relative paths inside code", () => {
    const body = "`[a](x.md)`\n\n```\n[a](x.md)\n```";
    expect(prepare(body)).toBe(body);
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
    const code = body.split("\n\n")[1];
    expect(out).toContain(code);
    expect(out).toContain(`After [it](${DIR}/a.md).`);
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
    const code = (markdown: string) => {
      const values: string[] = [];
      const visit = (node: Node) => {
        if (node.type === "code" || node.type === "inlineCode") values.push(node.value!);
        node.children?.forEach(visit);
      };
      visit(
        fromMarkdown(markdown, {
          extensions: [gfmTable()],
          mdastExtensions: [gfmTableFromMarkdown()],
        }) as unknown as Node,
      );
      return values;
    };
    expect(code(prepare(body))).toEqual(code(body));
  });
});
