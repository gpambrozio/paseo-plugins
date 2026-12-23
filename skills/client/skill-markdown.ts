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
 *   reference links become inline links and definitions are dropped (a top-level one ends the
 *   Markdown segment), so no reference is left for the host to resolve on its own;
 * - code blocks (fenced or indented) and code spans are never edited, and a segment starts at the
 *   start of its first line, so its code keeps its indentation.
 *
 * A block is returned exactly as written, as plain text to draw with `Text`, when it cannot be
 * made safe: it holds raw HTML (which the host converts to Markdown on its own terms), a
 * destination with no accurate target, or prose or inline code the host might link as a file
 * (including a backticked dot name such as `.gitignore`). So is every definition a plain-text
 * block refers to, so its destination stays readable. As a last guard, each Markdown segment is
 * parsed again and returned as written if it still holds any of those, or if its code blocks and
 * spans differ from the original's in any character or in number.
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

// The file extensions Paseo 0.20.0 links on their own (`assistant-file-links/extensions.ts`).
const FILE_EXTENSIONS =
  "astro|bash|c|cc|cjs|cpp|cs|css|csv|cts|cxx|env|fish|go|gql|gradle|graphql|h|hpp|htm|html|ini|java|" +
  "js|json|jsonc|jsx|kt|kts|less|lock|lua|md|mdx|mjs|mts|php|proto|py|rb|rs|sass|scss|sh|sql|" +
  "svelte|swift|toml|ts|tsx|txt|vue|xml|yaml|yml|zsh";
// Typographic, CJK and fullwidth punctuation that Paseo (0.20.0, `markdown/source.ts`)
// treats as the edge of a path or URL, as in `See “README.md”`. Treating it as an edge here too
// only finds more, never fewer, of the paths an older host would see.
const BOUNDARY =
  "\u2018\u2019\u201C\u201D\u2026\u3000-\u3003\u3008-\u3011\u3014-\u301F" +
  "\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65";
// A character that continues a word: ASCII word characters and non-ASCII outside BOUNDARY.
const NON_ASCII_WORD =
  "\u0080-\u2017\u201A-\u201B\u201E-\u2025\u2027-\u2FFF\u3004-\u3007\u3012-\u3013" +
  "\u3020-\uFF00\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A\uFF66-\uFFFF";
const WEB_URL = new RegExp(String.raw`https?:\/\/[^\s<>${BOUNDARY}]*`, "gi");
// Every alternative starts at a fixed character (`.`, one character before a separator, or a
// separator) and scans no further than the next separator or space, so a match attempt is linear
// in the length of the text, however long an unbroken token is.
const FILE_LIKE = new RegExp(
  [
    // a file name with an extension the host knows, `x.md` or `x.md:12`
    String.raw`\.(?:${FILE_EXTENSIONS})(?![\w${NON_ASCII_WORD}])`,
    // a path that starts like one: `/x`, `./x`, `../x`, `~/x`, `C:\x`, `\\host`, `file://`
    String.raw`(?:^|[^\w${NON_ASCII_WORD}@.%+~-])(?:[A-Za-z]:|\.{0,2}|~)[\\/][^\s]`,
    // two separators in one word, `a/b/c`
    String.raw`[\\/][^\s\\/]*[\\/]`,
    // one separator before a colon, `a/b:12`
    String.raw`[\\/][^\s\\/:]*:`,
  ].join("|"),
  "i",
);
// A name starting with a dot at the start of a code span, after a space, a separator or an
// opening quote or bracket: `.gitignore`, `config/.editorconfig`, `.git/`, `...args`. Paseo
// links a whole code span like that whatever its extension; it does not link them in prose. Any
// character may follow the dot, punctuation included: `config/.「設定」` is a file to Paseo 0.20.0.
const DOT_NAME = new RegExp(String.raw`(?:^|[\s\\/"'\x60(\[{<${BOUNDARY}])\.\S`);

/**
 * True when the host might turn some of `text` (prose, or with `code` a code span's content) into
 * a file link. The host recognises paths in plain prose and whole code spans that look like
 * paths, and resolves relative ones against the workspace. This is deliberately broader than the
 * host's grammar (the tests check it against Paseo 0.20.0's): a false alarm only shows a block as
 * plain text. A lone `and/or` is not a path to the host, and not to this.
 */
function mayLinkFile(text: string, code: boolean): boolean {
  const rest = text.replace(WEB_URL, " ");
  return FILE_LIKE.test(rest) || (code && DOT_NAME.test(rest));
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
        if (!insideLink && mayLinkFile(node.value ?? "", node.type === "inlineCode")) {
          this.fallback = true;
        }
        return;
      case "definition":
        // References become inline links, so the definition itself has nothing left to do. One
        // without an accurate target stays visible as text, so its path can still be read, and
        // so does one a plain-text segment refers to (see `prepareSkillMarkdown`), which has no
        // other way to show it.
        if (resolveDest(node.url ?? "", this.skillPath).kind === "text") {
          this.fallback = true;
        } else {
          this.edits.push({ ...at, text: "" });
        }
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
function unsafe(tree: MdNode): boolean {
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
        return !insideLink && mayLinkFile(node.value ?? "", node.type === "inlineCode");
      case "link":
        if (!isEmittable((node.url ?? "").trim())) return true;
        return (node.children ?? []).some((child) => check(child, true));
    }
    return (node.children ?? []).some((child) => check(child, insideLink));
  };
  return check(tree, false);
}

/** Every code block's and code span's text under `node`, in order: what a reader can copy. */
function codeValues(node: MdNode, out: string[] = []): string[] {
  if (node.type === "code" || node.type === "inlineCode") out.push(`${node.type}:${node.value}`);
  for (const child of node.children ?? []) codeValues(child, out);
  return out;
}

/** Adds the identifiers of the references under `node` that have a definition. */
function collectReferences(node: MdNode, definitions: ReadonlyMap<string, MdNode>, out: Set<string>) {
  if (
    (node.type === "linkReference" || node.type === "imageReference") &&
    definitions.has(node.identifier ?? "")
  ) {
    out.add(node.identifier ?? "");
  }
  for (const child of node.children ?? []) collectReferences(child, definitions, out);
}

/**
 * Where a top-level block's first line starts: a block starts after its indentation, but a
 * segment that dropped it would change the block (a fence indented two spaces would copy its
 * code with two extra spaces, a list's nested code would shift).
 */
function lineStart(text: string, offset: number): number {
  let at = offset;
  while (at > 0 && (text[at - 1] === " " || text[at - 1] === "\t")) at--;
  return at === 0 || text[at - 1] === "\n" || text[at - 1] === "\r" ? at : offset;
}

/** A top-level block: its edits, or `text` when it is shown as written. */
type Block = { node: MdNode; start: number; end: number; edits: Edit[]; text: boolean };
type Run = { start: number; end: number; edits: Edit[]; codes: string[]; blocks: MdNode[] };

/**
 * One pass over the top-level blocks. Returns the segments and the blocks of the Markdown runs
 * that failed the last guard and are shown as written.
 */
function segment(
  body: string,
  blocks: readonly Block[],
): { segments: SkillSegment[]; failed: MdNode[] } {
  const segments: SkillSegment[] = [];
  const failed: MdNode[] = [];
  let run: Run | null = null;
  const flush = () => {
    if (run) {
      const markdown = applyEdits(body, run.start, run.end, run.edits);
      const parsed = parse(markdown);
      // Copied code must come out exactly as the reader sees it in the skill: same blocks, same
      // spans, same whitespace. Anything else, or anything unsafe, is shown as written.
      if (unsafe(parsed) || codeValues(parsed).join("\0") !== run.codes.join("\0")) {
        segments.push({ kind: "text", text: body.slice(run.start, run.end) });
        for (const block of run.blocks) failed.push(block);
      } else {
        segments.push({ kind: "markdown", text: markdown });
      }
    }
    run = null;
  };

  for (const block of blocks) {
    if (block.text) {
      flush();
      segments.push({ kind: "text", text: body.slice(block.start, block.end) });
    } else if (block.node.type === "definition") {
      // Dropped. The run ends here rather than closing over the gap, which could join the
      // blocks on either side (two indented code examples would become one).
      flush();
    } else if (run) {
      run.end = block.end;
      for (const edit of block.edits) run.edits.push(edit);
      codeValues(block.node, run.codes);
      run.blocks.push(block.node);
    } else {
      const { start, end, edits, node } = block;
      run = { start, end, edits: [...edits], codes: codeValues(node), blocks: [node] };
    }
  }
  flush();
  return { segments, failed };
}

/**
 * Full passes allowed after the first. A pass after the first runs only when a Markdown run that
 * failed the last guard refers to a definition in a block still shown as Markdown; past this,
 * the whole body is shown as written rather than parsed again and again.
 */
const MAX_EXTRA_PASSES = 3;

/**
 * The segments to render, in order. `skillPath` is the path of the skill's `SKILL.md`.
 * Consecutive safe blocks share one Markdown segment; a block that cannot be made safe comes back
 * exactly as written, as a text segment, and so does every definition a text segment refers to.
 */
export function prepareSkillMarkdown(body: string, skillPath: string): SkillSegment[] {
  const tree = parse(body);
  const definitions = new Map<string, MdNode>();
  /** The top-level blocks holding a definition of each identifier. */
  const holders = new Map<string, Block[]>();
  const blocks: Block[] = [];
  const collect = (node: MdNode, block: Block | null) => {
    if (node.type === "definition" && node.identifier) {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
      if (block) {
        const list = holders.get(node.identifier);
        if (list) list.push(block);
        else holders.set(node.identifier, [block]);
      }
    }
    for (const child of node.children ?? []) collect(child, block);
  };
  for (const node of tree.children ?? []) {
    const at = span(node);
    const block: Block | null = at
      ? { node, start: lineStart(body, at.start), end: at.end, edits: [], text: false }
      : null;
    if (block) blocks.push(block);
    collect(node, block);
  }
  for (const block of blocks) {
    const rewriter = new BlockRewriter(skillPath, definitions);
    rewriter.visit(block.node, false);
    block.edits = rewriter.edits;
    block.text = rewriter.fallback;
  }

  // Every definition a plain-text block refers to is shown as written, which turns the block
  // holding it into text too, and that block may refer to more definitions. The queue visits
  // each block once as it turns, so a chain of them costs no more than the blocks themselves.
  const shown = new Set<string>();
  const show = (nodes: readonly MdNode[]): boolean => {
    let changed = false;
    const queue = [...nodes];
    for (let node = queue.pop(); node; node = queue.pop()) {
      const references = new Set<string>();
      collectReferences(node, definitions, references);
      for (const identifier of references) {
        if (shown.has(identifier)) continue;
        shown.add(identifier);
        for (const holder of holders.get(identifier) ?? []) {
          if (holder.text) continue;
          holder.text = changed = true;
          queue.push(holder.node);
        }
      }
    }
    return changed;
  };
  show(blocks.filter((block) => block.text).map((block) => block.node));

  // A Markdown run that fails the last guard is text as well, and only a full pass finds those.
  for (let pass = 0; pass <= MAX_EXTRA_PASSES; pass++) {
    const { segments, failed } = segment(body, blocks);
    if (!show(failed)) return segments;
  }
  return [{ kind: "text", text: body }];
}
