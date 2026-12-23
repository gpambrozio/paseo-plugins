/**
 * Paseo 0.20.0's own Markdown source preparation, for the tests only.
 *
 * `client/skill-markdown.ts` is only right if Paseo, given its output, finds no image to load and
 * nothing to link into the workspace. Rather than model that, the tests run Paseo's code: the
 * files in `paseo-0.20.0/` are copied unchanged from the commit the `v0.20.0` tag points at (see
 * its README and LICENSE), so the tests need no network. Each is checked against its SHA-256
 * here, then written to `skills/.paseo-host/` (ignored by git) with its `@/` imports pointed at
 * each other, the only change made to them.
 *
 * Raising `requirements.paseo` means replacing those files and moving `COMMIT` and the hashes to
 * that release.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** `v0.20.0` of getpaseo/paseo. */
const COMMIT = "9859141ab5edeee07ab516303b527d9da64e7d6a";
const FILES: Readonly<Record<string, string>> = {
  "components/markdown/source.ts":
    "2f8a73650ec4cb340a2fec3d11d1b3ad865465333b369bd4fc6a51185dbafdea",
  "components/markdown/html.ts": "7e745728b79f51ca61d496b5ac0a20c7c0c35f488c19cbd2dd24ba5187b61117",
  "components/markdown/math.ts":
    "3e85d0c40226be579380603b8da27d99a73a77ab4ae22d3130b773da6d7cb19a",
  "components/markdown/block-scan.ts":
    "7484938eef938e66ba88fe8337dbd7d29b69d428f6c258c66d780ea6688ae6c1",
  "assistant-file-links/parse.ts":
    "c7a4a08d253de068b79a628796a6aee473fdf47e8744a953b353c3e2e28c0251",
  "assistant-file-links/extensions.ts":
    "c150264f519cc53a45195fcdfe5519b69d395839cee52ccc8a9ef0ad1a6eb386",
  "utils/path.ts": "c6f480cb78071a64a618b428fab1d9dc630eca901244ec8473efa5d2c54ee3e2",
};
/** The app's `@/` alias, resolved by hand. The `assistant-file-links` index pulls in React. */
const ALIASES: Readonly<Record<string, string>> = {
  '"@/assistant-file-links"': '"../../assistant-file-links/parse"',
  '"@/assistant-file-links/extensions"': '"../../assistant-file-links/extensions"',
  '"@/utils/path"': '"../utils/path"',
};

const HERE = dirname(fileURLToPath(import.meta.url));
const ORIGINALS = join(HERE, "paseo-0.20.0", "src");
const CACHE = join(HERE, "..", ".paseo-host", COMMIT, "src");

export type PreparedMarkdown = {
  images: { source: string }[];
  linkRecognition: { text: RegExp; inlineCode: RegExp };
  render(): string;
};

export type FileLinkClassification = { kind: string } | null;

export type PaseoMarkdown = {
  prepareMarkdownSource(source: string, workspaceRoot?: string): PreparedMarkdown;
  /** How Paseo classifies a whole code span's text; anything but `external` is a file link. */
  classifyAssistantFileLink(
    value: string,
    options?: { workspaceRoot?: string },
  ): FileLinkClassification;
};

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Paseo 0.20.0's `prepareMarkdownSource`, exactly as the app runs it. */
export async function loadPaseoMarkdown(): Promise<PaseoMarkdown> {
  for (const [path, hash] of Object.entries(FILES)) {
    let text = await readFile(join(ORIGINALS, path), "utf8");
    if (sha256(text) !== hash) throw new Error(`Paseo's ${path} does not match its pinned SHA-256`);
    for (const [from, to] of Object.entries(ALIASES)) text = text.replaceAll(from, to);
    const target = join(CACHE, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  const load = (path: string) => import(/* @vite-ignore */ pathToFileURL(join(CACHE, path)).href);
  const source = await load("components/markdown/source.ts");
  const parse = await load("assistant-file-links/parse.ts");
  return {
    prepareMarkdownSource: source.prepareMarkdownSource,
    classifyAssistantFileLink: parse.classifyAssistantFileLink,
  };
}
