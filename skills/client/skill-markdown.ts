/**
 * Prepares a skill's `SKILL.md` text for the host's Markdown component.
 *
 * Two things cannot be left to that component. A skill's text is untrusted, and the component
 * fetches an image as soon as it mounts (HTML `<img>` becomes a Markdown image first), so an
 * image would report the view to whoever hosts it. And it takes text only, so it resolves a
 * relative destination against the workspace, never against the skill's own directory.
 *
 * Rewriting the raw text with patterns kept racing the host's real CommonMark parse, so this
 * parses the text with the parser Paseo uses (`mdast-util-from-markdown` plus GFM tables) and
 * edits only what that parse found:
 *
 * - every image, reference image and HTML `<img>` becomes a link the reader opens on purpose (or
 *   plain text inside a link);
 * - every link, reference link and HTML anchor gets its destination resolved against the skill's
 *   directory; reference links become inline links and definitions are dropped, so no reference
 *   is left for the host to resolve on its own;
 * - code blocks (fenced or indented) and code spans are never edited.
 *
 * Where no accurate destination exists, the whole top-level block is returned as plain text, to be
 * drawn with `Text`: readable, the destination as written, and nothing for the host to link. As a
 * last guard, each Markdown segment is parsed again and falls back to plain text if it still holds
 * an image, a definition, or a destination this file would not produce.
 */
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import { decodeString } from "micromark-util-decode-string";

/** A run of the document: Markdown for the host's component, or text to show as written. */
export type SkillSegment = { kind: "markdown" | "text"; text: string };

/**
 * The parts of an mdast node read here. Declared locally because `mdast` is a types-only package
 * the daemon would otherwise have to resolve at install time.
 */
type MdNode = {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MdNode[];
  url?: string;
  title?: string | null;
  alt?: string | null;
  identifier?: string;
};

type Dest = { kind: "keep" } | { kind: "resolved"; dest: string } | { kind: "text" };
type Edit = { start: number; end: number; text: string };

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const KEPT_SCHEMES = /^(https?|mailto):/i;

function parse(text: string): MdNode {
  return fromMarkdown(text, {
    extensions: [gfmTable()],
    mdastExtensions: [gfmTableFromMarkdown()],
  }) as unknown as MdNode;
}

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** Where a destination points, judged against the directory holding the skill's SKILL.md. */
function resolveDest(raw: string, skillPath: string): Dest {
  const dest = raw.trim();
  if (dest === "" || dest.startsWith("#")) return { kind: "keep" };
  if (SCHEME.test(dest)) return KEPT_SCHEMES.test(dest) ? { kind: "keep" } : { kind: "text" };
  // `/x` could be a filesystem path or a repository root, `//x` a host: neither is knowable here.
  if (dest.startsWith("/") || dest.startsWith("\\")) return { kind: "text" };
  if (!skillPath.startsWith("/") || skillPath.includes("\\")) return { kind: "text" };

  const hashAt = dest.indexOf("#");
  const fragment = hashAt < 0 ? "" : dest.slice(hashAt);
  const beforeFragment = hashAt < 0 ? dest : dest.slice(0, hashAt);
  const queryAt = beforeFragment.indexOf("?");
  const relative = safeDecode(queryAt < 0 ? beforeFragment : beforeFragment.slice(0, queryAt));
  if (relative === null || relative.includes("\\") || relative.includes("\0")) {
    return { kind: "text" };
  }

  const parts = skillPath.split("/").filter(Boolean);
  parts.pop(); // SKILL.md itself; what is left is the skill's directory
  for (const part of relative.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return { kind: "text" };
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  const encoded = parts.map((part) => encodeURIComponent(part)).join("/");
  return { kind: "resolved", dest: `/${encoded}${fragment.replace(/\s/g, encodeURIComponent)}` };
}

/** A destination this file may emit: kept web links, in-page anchors, or a resolved path. */
function isEmittable(url: string): boolean {
  return (
    url === "" ||
    url.startsWith("#") ||
    KEPT_SCHEMES.test(url) ||
    (url.startsWith("/") && !url.startsWith("//"))
  );
}

/** Every ASCII punctuation character escaped, so the text parses back as exactly this text. */
function escapeText(text: string): string {
  return text.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

/** A link destination that parses back as `dest`. */
function formatDest(dest: string): string {
  if (/^[^\s()<>\\&]*$/.test(dest)) return dest;
  const inner = dest.replace(/[<>\r\n]/g, encodeURIComponent).replace(/[\\&]/g, "\\$&");
  return `<${inner}>`;
}

function formatTitle(title: string | null | undefined): string {
  return title ? ` "${title.replace(/["\\]/g, "\\$&")}"` : "";
}

function imageLabel(alt: string | null | undefined): string {
  return `Image: ${escapeText(alt?.trim() || "image")}`;
}

// The tag grammar of Paseo's HTML conversion, which turns `<img>` and `<a>` into Markdown.
const ATTRIBUTE = String.raw`\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>\x60]+|'[^']*'|"[^"]*"))?`;
const TAG = String.raw`<(?:[A-Za-z][A-Za-z0-9-]*(?:${ATTRIBUTE})*\s*\/?|\/[A-Za-z][A-Za-z0-9-]*\s*)>`;
const HTML = new RegExp(String.raw`(?<!\\)(?:<!--[\s\S]*?-->|${TAG})`, "gi");
const ATTRIBUTE_VALUE =
  /\s([A-Za-z_:][\w.:-]*)(?:\s*=\s*(?:([^\s"'=<>`]+)|'([^']*)'|"([^"]*)"))?/g;

/** A tag's attributes, entities decoded; the first of a repeated name wins. */
function attributes(tag: string): Map<string, string> {
  const result = new Map<string, string>();
  const rest = tag.replace(/^<\/?[A-Za-z][A-Za-z0-9-]*/, "");
  for (const match of rest.matchAll(ATTRIBUTE_VALUE)) {
    const name = match[1].toLowerCase();
    if (!result.has(name)) result.set(name, decodeString(match[2] ?? match[3] ?? match[4] ?? ""));
  }
  return result;
}

function htmlAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** Collects the edits for one top-level block; `fallback` means it cannot be made safe. */
class BlockRewriter {
  edits: Edit[] = [];
  fallback = false;

  constructor(
    private readonly source: string,
    private readonly skillPath: string,
    private readonly definitions: ReadonlyMap<string, MdNode>,
    // Shared across blocks like the host's own anchor stack: one entry per open `<a>`.
    private readonly anchors: boolean[],
  ) {}

  visit(node: MdNode, insideLink: boolean): void {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) {
      this.fallback = true;
      return;
    }
    switch (node.type) {
      case "code":
      case "inlineCode":
        return; // literal, copied exactly as written
      case "definition":
        // References become inline links, so the definition itself has nothing left to do. One
        // without an accurate target stays visible as text, so its path can still be read.
        if (resolveDest(node.url ?? "", this.skillPath).kind === "text") this.fallback = true;
        else this.edits.push({ start, end, text: "" });
        return;
      case "image":
      case "imageReference":
        this.image(node, start, end, insideLink);
        return;
      case "link":
      case "linkReference":
        this.link(node, start, end);
        return;
      case "html":
        this.html(start, end, insideLink);
        return;
    }
    for (const child of node.children ?? []) this.visit(child, insideLink);
  }

  private target(node: MdNode): MdNode | undefined {
    return node.type.endsWith("Reference") ? this.definitions.get(node.identifier ?? "") : node;
  }

  private insideAnchor(): boolean {
    return this.anchors.includes(true);
  }

  private image(node: MdNode, start: number, end: number, insideLink: boolean) {
    const label = imageLabel(node.alt);
    const target = this.target(node);
    if (insideLink || this.insideAnchor()) {
      this.edits.push({ start, end, text: label });
    } else if (!target) {
      this.fallback = true;
    } else {
      this.edits.push({ start, end, text: this.imageLink(label, target.url ?? "") });
    }
  }

  /** `[label](dest)` for an image's source, `label` when it has none to open. */
  private imageLink(label: string, raw: string): string {
    const dest = resolveDest(raw, this.skillPath);
    if (dest.kind === "text") this.fallback = true;
    if (dest.kind === "resolved") return `[${label}](${formatDest(dest.dest)})`;
    return KEPT_SCHEMES.test(raw.trim()) ? `[${label}](${formatDest(raw.trim())})` : label;
  }

  private link(node: MdNode, start: number, end: number) {
    const target = this.target(node);
    const dest = target ? resolveDest(target.url ?? "", this.skillPath) : null;
    if (!target || !dest || dest.kind === "text") {
      this.fallback = true;
      return;
    }
    const url = dest.kind === "resolved" ? dest.dest : (target.url ?? "").trim();
    const suffix = `](${formatDest(url)}${formatTitle(target.title)})`;
    const children = node.children ?? [];
    const first = children[0]?.position?.start.offset;
    const last = children.at(-1)?.position?.end.offset;
    if (first === undefined || last === undefined) {
      this.edits.push({ start, end, text: `[${suffix}` });
      return;
    }
    this.edits.push({ start, end: first, text: "[" }, { start: last, end, text: suffix });
    for (const child of children) this.visit(child, true);
  }

  /** Rewrites `<img>` and `<a>` in raw HTML, which the host would turn into Markdown. */
  private html(start: number, end: number, insideLink: boolean) {
    const raw = this.source.slice(start, end);
    for (const match of raw.matchAll(HTML)) {
      const tag = match[0];
      if (tag.startsWith("<!--")) continue;
      const at = start + match.index;
      const closing = tag.startsWith("</");
      const name = /^<\/?([\w-]+)/.exec(tag)?.[1].toLowerCase();
      if (name === "img" && !closing) {
        const attrs = attributes(tag);
        const label = imageLabel(attrs.get("alt"));
        const src = attrs.get("src");
        const text =
          src === undefined || insideLink || this.insideAnchor()
            ? label
            : this.imageLink(label, src);
        this.edits.push({ start: at, end: at + tag.length, text });
      } else if (name === "a" && closing) {
        this.anchors.pop();
      } else if (name === "a") {
        const href = attributes(tag).get("href");
        this.anchors.push(href !== undefined);
        if (href === undefined) continue;
        const dest = resolveDest(href, this.skillPath);
        if (dest.kind === "text") {
          this.fallback = true;
          continue;
        }
        const url = dest.kind === "resolved" ? dest.dest : href.trim();
        this.edits.push({
          start: at,
          end: at + tag.length,
          text: `<a href="${htmlAttribute(url)}">`,
        });
      }
    }
  }
}

function applyEdits(source: string, start: number, end: number, edits: readonly Edit[]): string {
  let out = "";
  let cursor = start;
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    out += source.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  return out + source.slice(cursor, end);
}

/** The last guard: true when Markdown still holds something this file should have rewritten. */
function unsafe(markdown: string): boolean {
  const check = (node: MdNode): boolean => {
    switch (node.type) {
      case "image":
      case "imageReference":
      case "definition":
      case "linkReference":
        return true;
      case "link":
        return !isEmittable((node.url ?? "").trim());
      case "html": {
        const value = markdown.slice(node.position?.start.offset, node.position?.end.offset);
        if (/<img\b/i.test(value)) return true;
        for (const match of value.matchAll(HTML)) {
          if (!/^<a\b/i.test(match[0])) continue;
          const href = attributes(match[0]).get("href");
          if (href !== undefined && !isEmittable(href.trim())) return true;
        }
        return false;
      }
    }
    return (node.children ?? []).some(check);
  };
  return check(parse(markdown));
}

/**
 * The segments to render, in order. `skillPath` is the path of the skill's `SKILL.md`.
 * Consecutive safe blocks share one Markdown segment; a block that cannot be made safe comes back
 * exactly as written, as a text segment.
 */
export function prepareSkillMarkdown(body: string, skillPath: string): SkillSegment[] {
  const tree = parse(body);
  const definitions = new Map<string, MdNode>();
  const collect = (node: MdNode) => {
    if (node.type === "definition" && node.identifier && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node);
    }
    node.children?.forEach(collect);
  };
  collect(tree);

  const anchors: boolean[] = [];
  const segments: SkillSegment[] = [];
  let run: { start: number; end: number; edits: Edit[] } | null = null;
  const flush = () => {
    if (!run) return;
    // Trimmed because a dropped trailing definition leaves its blank lines behind.
    const markdown = applyEdits(body, run.start, run.end, run.edits).trimEnd();
    if (markdown.trim() !== "") {
      segments.push(
        unsafe(markdown)
          ? { kind: "text", text: body.slice(run.start, run.end) }
          : { kind: "markdown", text: markdown },
      );
    }
    run = null;
  };

  for (const block of tree.children ?? []) {
    const start = block.position?.start.offset;
    const end = block.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const rewriter = new BlockRewriter(body, skillPath, definitions, anchors);
    rewriter.visit(block, false);
    if (rewriter.fallback) {
      flush();
      segments.push({ kind: "text", text: body.slice(start, end) });
    } else if (run) {
      run.end = end;
      run.edits.push(...rewriter.edits);
    } else {
      run = { start, end, edits: rewriter.edits };
    }
  }
  flush();
  return segments;
}
