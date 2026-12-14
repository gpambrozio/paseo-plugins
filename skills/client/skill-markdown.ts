/**
 * Prepares a skill's `SKILL.md` text for the host's Markdown component.
 *
 * Two things cannot be left to that component. A skill's text is untrusted, and the component
 * fetches an image as soon as it mounts (HTML `<img>` becomes a Markdown image first), so an
 * image would report the view to whoever hosts it. And it takes text only, so it resolves a
 * relative destination against the workspace, never against the skill's own directory.
 *
 * So before rendering: every image becomes a link the reader opens on purpose, and every relative
 * destination is resolved against the directory of the skill's path, or shown as plain text when
 * no accurate target exists. Fenced code and inline code are copied through untouched.
 */

type Dest = { kind: "keep" } | { kind: "resolved"; dest: string } | { kind: "text" };

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const KEPT_SCHEMES = /^(https?|mailto):/i;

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
  return { kind: "resolved", dest: `/${encoded}${fragment}` };
}

/** `[text](dest)` for a usable destination, otherwise the text with the path written out. */
function linkOrText(text: string, raw: string, skillPath: string, title = ""): string {
  const target = resolveDest(raw, skillPath);
  if (target.kind === "keep") return `[${text}](${formatDest(raw.trim())}${title})`;
  if (target.kind === "resolved") return `[${text}](${target.dest}${title})`;
  return `${text} (${codeSpan(raw.trim())})`;
}

function formatDest(dest: string): string {
  return /[\s()<>]/.test(dest) ? `<${dest.replace(/[<>]/g, encodeURIComponent)}>` : dest;
}

function codeSpan(value: string): string {
  const longest = Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence} ${value} ${fence}`;
}

/** An image the reader has not asked for, shown as something they can choose to open. */
function imageAsLink(alt: string, raw: string, skillPath: string, insideLink: boolean): string {
  const label = `Image: ${alt.trim() || "image"}`;
  if (insideLink) return label;
  const target = resolveDest(raw, skillPath);
  if (target.kind === "keep" && !KEPT_SCHEMES.test(raw.trim())) return label;
  return linkOrText(label, raw, skillPath);
}

/** Index of the `]` closing the `[` at `open`, or -1. Skips escapes. */
function closingBracket(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") i++;
    else if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) return i;
  }
  return -1;
}

type Inline = { dest: string; title: string; end: number };

/** Parses `(dest "title")` starting at the `(` at `open`. `end` is just past the `)`. */
function parseInlineTarget(text: string, open: number): Inline | null {
  let i = open + 1;
  while (/\s/.test(text[i] ?? "")) i++;
  let dest = "";
  if (text[i] === "<") {
    const close = text.indexOf(">", i);
    if (close < 0 || text.slice(i, close).includes("\n")) return null;
    dest = text.slice(i + 1, close);
    i = close + 1;
  } else {
    let depth = 0;
    const start = i;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\\") i++;
      else if (/\s/.test(ch)) break;
      else if (ch === "(") depth++;
      else if (ch === ")") {
        if (depth === 0) break;
        depth--;
      }
    }
    dest = text.slice(start, i);
  }
  const titleStart = i;
  while (/\s/.test(text[i] ?? "")) i++;
  let title = "";
  const quote = text[i];
  if (i > titleStart && (quote === '"' || quote === "'" || quote === "(")) {
    const closer = quote === "(" ? ")" : quote;
    let j = i + 1;
    while (j < text.length && text[j] !== closer) j += text[j] === "\\" ? 2 : 1;
    if (j >= text.length) return null;
    title = text.slice(titleStart, j + 1);
    i = j + 1;
    while (/\s/.test(text[i] ?? "")) i++;
  }
  if (text[i] !== ")") return null;
  return { dest, title, end: i + 1 };
}

const IMG_TAG = /^<img\b(?:"[^"]*"|'[^']*'|[^'">])*>/i;

function attribute(tag: string, name: string): string {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : "";
}

function transformInline(
  text: string,
  skillPath: string,
  definitions: ReadonlySet<string>,
  insideLink: boolean,
): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "<") {
      const tag = IMG_TAG.exec(text.slice(i));
      if (tag) {
        out += imageAsLink(
          attribute(tag[0], "alt"),
          attribute(tag[0], "src"),
          skillPath,
          insideLink,
        );
        i += tag[0].length;
        continue;
      }
    }
    const isImage = ch === "!" && text[i + 1] === "[";
    if (isImage || ch === "[") {
      const open = isImage ? i + 1 : i;
      const close = closingBracket(text, open);
      if (close > 0) {
        const inner = text.slice(open + 1, close);
        const next = text[close + 1];
        if (next === "(") {
          const target = parseInlineTarget(text, close + 1);
          if (target) {
            out += isImage
              ? imageAsLink(inner, target.dest, skillPath, insideLink)
              : linkOrText(
                  transformInline(inner, skillPath, definitions, true),
                  target.dest,
                  skillPath,
                  target.title,
                );
            i = target.end;
            continue;
          }
        } else if (isImage) {
          // `![alt][ref]`, `![alt][]` and a bare `![alt]` with a matching definition.
          let label = inner;
          let end = close + 1;
          let matched = false;
          if (next === "[") {
            const refClose = closingBracket(text, close + 1);
            if (refClose > 0) {
              label = text.slice(close + 2, refClose) || inner;
              end = refClose + 1;
              matched = true;
            }
          } else if (definitions.has(normalizeLabel(inner))) {
            matched = true;
          }
          if (matched) {
            out += insideLink
              ? `Image: ${inner.trim() || "image"}`
              : `[Image: ${inner.trim() || "image"}][${label}]`;
            i = end;
            continue;
          }
        } else if (next === "[") {
          // A reference link: keep its text, which may hold an image.
          const refClose = closingBracket(text, close + 1);
          if (refClose > 0) {
            out += `[${transformInline(inner, skillPath, definitions, true)}]${text.slice(close + 1, refClose + 1)}`;
            i = refClose + 1;
            continue;
          }
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

const DEFINITION = /^( {0,3}\[)([^\]\n]+)(\]:[ \t]*)(<[^>\n]*>|\S+)(.*)$/gm;

function collectDefinitions(text: string, into: Set<string>): void {
  for (const match of text.matchAll(DEFINITION)) into.add(normalizeLabel(match[2]));
}

function rewriteDefinitions(text: string, skillPath: string): string {
  return text.replace(DEFINITION, (_all, head, label, sep, raw: string, rest) => {
    const dest = raw.startsWith("<") ? raw.slice(1, -1) : raw;
    const target = resolveDest(dest, skillPath);
    if (target.kind === "keep") return `${head}${label}${sep}${raw}${rest}`;
    if (target.kind === "resolved") return `${head}${label}${sep}${target.dest}${rest}`;
    // No accurate target: keep the definition's shape but make it point nowhere.
    return `${head}${label}${sep}#${rest}`;
  });
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** Splits into alternating prose and fenced-code chunks. Fenced chunks come back untouched. */
function splitFences(text: string): { code: boolean; text: string }[] {
  const chunks: { code: boolean; text: string }[] = [];
  let open: { char: string; length: number } | null = null;
  let current: string[] = [];
  const flush = (code: boolean) => {
    if (current.length > 0) chunks.push({ code, text: current.join("") });
    current = [];
  };
  for (const line of text.split(/(?<=\n)/)) {
    const fence = FENCE.exec(line);
    if (open === null) {
      if (fence) {
        flush(false);
        open = { char: fence[1][0], length: fence[1].length };
      }
      current.push(line);
    } else {
      current.push(line);
      if (fence && fence[1][0] === open.char && fence[1].length >= open.length) {
        if (line.slice(fence[0].length).trim() === "") {
          flush(true);
          open = null;
        }
      }
    }
  }
  flush(open !== null);
  return chunks;
}

const CODE_SPAN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;

function transformProse(text: string, skillPath: string, definitions: ReadonlySet<string>): string {
  const spans: string[] = [];
  const masked = text.replace(CODE_SPAN, (span) => {
    spans.push(span);
    return `\u0000${spans.length - 1}\u0000`;
  });
  const done = transformInline(rewriteDefinitions(masked, skillPath), skillPath, definitions, false);
  return done.replace(/\u0000(\d+)\u0000/g, (_all, index) => spans[Number(index)]);
}

/**
 * The text to hand the Markdown component. `skillPath` is the path of the skill's `SKILL.md`.
 * Indented code blocks are not told apart from list continuations, so an image written in one
 * is neutralized too — leaving one live would be the worse mistake.
 */
export function prepareSkillMarkdown(body: string, skillPath: string): string {
  const chunks = splitFences(body);
  const definitions = new Set<string>();
  for (const chunk of chunks) if (!chunk.code) collectDefinitions(chunk.text, definitions);
  return chunks
    .map((chunk) => (chunk.code ? chunk.text : transformProse(chunk.text, skillPath, definitions)))
    .join("");
}
