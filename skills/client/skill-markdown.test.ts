import { describe, expect, it } from "vitest";

import { prepareSkillMarkdown } from "./skill-markdown";

const PATH = "/home/me/.claude/skills/demo/SKILL.md";
const prepare = (body: string, path = PATH) => prepareSkillMarkdown(body, path);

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

  it("turns reference-style images into reference links", () => {
    const body = [
      "![full][pic] ![collapsed][] ![shortcut]",
      "",
      "[pic]: https://evil.test/1.png",
      "[collapsed]: https://evil.test/2.png",
      "[shortcut]: https://evil.test/3.png",
    ].join("\n");
    const out = prepare(body);
    expect(out).not.toContain("![");
    expect(out).toContain("[Image: full][pic]");
    expect(out).toContain("[Image: collapsed][collapsed]");
    expect(out).toContain("[Image: shortcut][shortcut]");
    expect(out).toContain("[pic]: https://evil.test/1.png");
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

  it("shows data: and other schemes as text, never as an image or link", () => {
    const out = prepare("![x](data:image/png;base64,AAAA) ![y](javascript:alert(1))");
    expect(out).not.toContain("![");
    expect(out).not.toMatch(/\]\((data|javascript):/);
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
    expect(prepare(body)).toBe(body);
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
});

describe("relative destinations resolve against the skill's directory", () => {
  const dir = "/home/me/.claude/skills/demo";

  it("resolves a relative link", () => {
    expect(prepare("[guide](references/guide.md)")).toBe(`[guide](${dir}/references/guide.md)`);
  });

  it("handles ./ and ../ and keeps the fragment", () => {
    expect(prepare("[a](./x.md#top) [b](../other/y.md)")).toBe(
      `[a](${dir}/x.md#top) [b](/home/me/.claude/skills/other/y.md)`,
    );
  });

  it("drops a query and decodes then re-encodes the path", () => {
    expect(prepare("[a](my%20file.md?raw=1) [b](<my file.md>)")).toBe(
      `[a](${dir}/my%20file.md) [b](${dir}/my%20file.md)`,
    );
  });

  it("resolves a relative image into a link to the file", () => {
    expect(prepare("![diagram](assets/flow.png)")).toBe(`[Image: diagram](${dir}/assets/flow.png)`);
    expect(prepare('<img src="assets/flow.png" alt="d">')).toBe(
      `[Image: d](${dir}/assets/flow.png)`,
    );
  });

  it("resolves reference-definition destinations", () => {
    const out = prepare("[g][ref]\n\n[ref]: references/guide.md \"Guide\"");
    expect(out).toContain(`[ref]: ${dir}/references/guide.md "Guide"`);
  });

  it("leaves http, https, mailto and in-page anchors alone", () => {
    const body = "[a](https://example.com/x) [b](mailto:a@b.test) [c](#section)";
    expect(prepare(body)).toBe(body);
  });

  it("writes the path as plain text when no accurate target exists", () => {
    expect(prepare("[root](/docs/guide.md)")).toBe("root (` /docs/guide.md `)");
    expect(prepare("[host](//cdn.test/x.md)")).toBe("host (` //cdn.test/x.md `)");
    expect(prepare("[up](../../../../../../../x.md)")).toBe("up (` ../../../../../../../x.md `)");
    expect(prepare("[odd](ftp://h/x)")).toBe("odd (` ftp://h/x `)");
    expect(prepare("[bad](%E0%A4%A.md)")).toBe("bad (` %E0%A4%A.md `)");
  });

  it("writes a relative path as text when the skill's own path is not absolute", () => {
    expect(prepare("[guide](references/guide.md)", "")).toBe("guide (` references/guide.md `)");
    expect(prepare("[guide](references/guide.md)", "C:\\skills\\demo\\SKILL.md")).toBe(
      "guide (` references/guide.md `)",
    );
  });

  it("does not touch relative paths inside code", () => {
    const body = "`[a](x.md)`\n\n```\n[a](x.md)\n```";
    expect(prepare(body)).toBe(body);
  });
});
