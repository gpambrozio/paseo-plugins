/**
 * Prepares a skill's `SKILL.md` text for the host's Markdown component.
 *
 * Two things cannot be left to that component. A skill's text is untrusted, and the component
 * fetches an image as soon as it mounts, so an image would report the view to whoever hosts it.
 * And it takes text only, so every relative destination it opens resolves against the workspace,
 * never against the skill's own directory. That includes links it infers: a file name or path in
 * prose or in inline code becomes a tappable link.
 *
 * So this parses the text with the parser Paseo uses (`mdast-util-from-markdown` plus GFM tables,
 * pinned to Paseo's versions) and, per top-level block, either rewrites what that parse found or
 * gives up on the block:
 *
 * - every image and reference image becomes a link the reader opens on purpose (plain text inside
 *   another link);
 * - every link and reference link gets its destination resolved against the skill's directory;
 *   reference links become inline links and definitions are dropped, so no reference is left for
 *   the host to resolve on its own;
 * - code blocks (fenced or indented) and code spans are never edited.
 *
 * A block is returned exactly as written, as plain text to draw with `Text`, when it cannot be
 * made safe: it holds raw HTML (which the host converts to Markdown on its own terms), a
 * destination with no accurate target, or prose or inline code the host might link as a file. As a
 * last guard, each Markdown segment is parsed again and returned as written if it still holds any
 * of those.
 */
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";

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
  value?: string;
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

// The file extensions Paseo 0.13 links on their own (`assistant-file-links/extensions.ts`).
const FILE_EXTENSIONS =
  "astro|bash|c|cc|cjs|cpp|cs|css|cts|cxx|env|fish|go|gql|gradle|graphql|h|hpp|htm|html|ini|java|" +
  "js|json|jsonc|jsx|kt|kts|less|lock|lua|md|mdx|mjs|mts|php|proto|py|rb|rs|sass|scss|sh|sql|" +
  "svelte|swift|toml|ts|tsx|txt|vue|xml|yaml|yml|zsh";
const WEB_URL = /https?:\/\/[^\s<>]*/gi;
const FILE_LIKE = new RegExp(
  [
    // a file name with an extension the host knows, `x.md` or `x.md:12`
    String.raw`\.(?:${FILE_EXTENSIONS})(?![\w\u0080-\uFFFF])`,
    // a path that starts like one: `/x`, `./x`, `../x`, `~/x`, `C:\x`, `\\host`, `file://`
    String.raw`(?:^|[^\w\u0080-\uFFFF@.%+~-])(?:[A-Za-z]:|\.{0,2}|~)[\\/][^\s]`,
    // two separators in one word, `a/b/c`
    String.raw`[^\s\\/]*[\\/][^\s\\/]*[\\/]`,
    // one separator before a colon, `a/b:12`
    String.raw`[\\/][^\s\\/:]*:`,
  ].join("|"),
  "i",
);

/**
 * True when the host might turn some of `text` (prose, or a code span's content) into a file link.
 * The host recognises paths in plain prose and whole code spans that look like paths, and
 * resolves relative ones against the workspace. This is deliberately broader than the host's
 * grammar (the tests check it against Paseo 0.13's): a false alarm only shows a block as plain
 * text. A lone `and/or` is not a path to the host, and not to this.
 */
function mayLinkFile(text: string): boolean {
  return FILE_LIKE.test(text.replace(WEB_URL, " "));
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

function span(node: MdNode): { start: number; end: number } | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? null : { start, end };
}

/** Collects the edits for one top-level block; `fallback` means it cannot be made safe. */
class BlockRewriter {
  edits: Edit[] = [];
  fallback = false;

  constructor(
    private readonly skillPath: string,
    private readonly definitions: ReadonlyMap<string, MdNode>,
  ) {}

  visit(node: MdNode, insideLink: boolean): void {
    if (this.fallback) return;
    const at = span(node);
    if (!at) {
      this.fallback = true;
      return;
    }
    switch (node.type) {
      case "html":
        // The host turns HTML into Markdown with its own rules for block boundaries, code and
        // anchors, after this parse; what that produces is not knowable from here.
        this.fallback = true;
        return;
      case "code":
        return; // a code block is copied exactly as written, and the host never links in one
      case "inlineCode":
      case "text":
        // The host never recognises a link inside another link.
        if (!insideLink && mayLinkFile(node.value ?? "")) this.fallback = true;
        return;
      case "definition":
        // References become inline links, so the definition itself has nothing left to do. One
        // without an accurate target stays visible as text, so its path can still be read.
        if (resolveDest(node.url ?? "", this.skillPath).kind === "text") this.fallback = true;
        else this.edits.push({ ...at, text: "" });
        return;
      case "image":
      case "imageReference":
        this.image(node, at, insideLink);
        return;
      case "link":
      case "linkReference":
        this.link(node, at);
        return;
    }
    for (const child of node.children ?? []) this.visit(child, insideLink);
  }

  private target(node: MdNode): MdNode | undefined {
    return node.type.endsWith("Reference") ? this.definitions.get(node.identifier ?? "") : node;
  }

  private image(node: MdNode, at: { start: number; end: number }, insideLink: boolean) {
    const label = imageLabel(node.alt);
    const target = this.target(node);
    if (insideLink) {
      this.edits.push({ ...at, text: label });
      return;
    }
    const raw = (target?.url ?? "").trim();
    const dest = resolveDest(raw, this.skillPath);
    if (!target || dest.kind === "text") {
      this.fallback = true;
    } else if (dest.kind === "resolved") {
      this.edits.push({ ...at, text: `[${label}](${formatDest(dest.dest)})` });
    } else {
      this.edits.push({ ...at, text: KEPT_SCHEMES.test(raw) ? `[${label}](${formatDest(raw)})` : label });
    }
  }

  private link(node: MdNode, at: { start: number; end: number }) {
    const target = this.target(node);
    const dest = target ? resolveDest(target.url ?? "", this.skillPath) : null;
    if (!target || !dest || dest.kind === "text") {
      this.fallback = true;
      return;
    }
    const url = dest.kind === "resolved" ? dest.dest : (target.url ?? "").trim();
    const suffix = `](${formatDest(url)}${formatTitle(target.title)})`;
    const children = node.children ?? [];
    const first = children[0] && span(children[0]);
    const last = children.at(-1) && span(children.at(-1)!);
    if (!first || !last) {
      this.edits.push({ ...at, text: `[${suffix}` });
      return;
    }
    this.edits.push(
      { start: at.start, end: first.start, text: "[" },
      { start: last.end, end: at.end, text: suffix },
    );
    for (const child of children) this.visit(child, true);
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

/** The last guard: true when Markdown still holds something this file should have removed. */
function unsafe(markdown: string): boolean {
  const check = (node: MdNode, insideLink: boolean): boolean => {
    switch (node.type) {
      case "html":
      case "image":
      case "imageReference":
      case "definition":
      case "linkReference":
        return true;
      case "code":
        return false;
      case "inlineCode":
      case "text":
        return !insideLink && mayLinkFile(node.value ?? "");
      case "link":
        if (!isEmittable((node.url ?? "").trim())) return true;
        return (node.children ?? []).some((child) => check(child, true));
    }
    return (node.children ?? []).some((child) => check(child, insideLink));
  };
  return check(parse(markdown), false);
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

  const segments: SkillSegment[] = [];
  let run: { start: number; end: number; edits: Edit[] } | null = null;
  // Top-level definitions dropped since the run's last block. Removed only if the run goes on
  // past them; otherwise they sit outside it, so the run ends exactly where its last block does.
  let dropped: Edit[] = [];
  const flush = () => {
    if (run) {
      const markdown = applyEdits(body, run.start, run.end, run.edits);
      segments.push(
        unsafe(markdown)
          ? { kind: "text", text: body.slice(run.start, run.end) }
          : { kind: "markdown", text: markdown },
      );
    }
    run = null;
    dropped = [];
  };

  for (const block of tree.children ?? []) {
    const at = span(block);
    if (!at) continue;
    const rewriter = new BlockRewriter(skillPath, definitions);
    rewriter.visit(block, false);
    if (rewriter.fallback) {
      flush();
      segments.push({ kind: "text", text: body.slice(at.start, at.end) });
    } else if (block.type === "definition") {
      dropped.push(...rewriter.edits);
    } else if (run) {
      run.end = at.end;
      run.edits.push(...dropped, ...rewriter.edits);
      dropped = [];
    } else {
      run = { ...at, edits: rewriter.edits };
    }
  }
  flush();
  return segments;
}
