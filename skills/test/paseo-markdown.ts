/**
 * Paseo 0.13.0's own Markdown source preparation, for the tests only.
 *
 * `client/skill-markdown.ts` is only right if Paseo, given its output, finds no image to load and
 * nothing to link into the workspace. Rather than model that, the tests run Paseo's code: the
 * files in `paseo-0.13.0/` are copied unchanged from the commit the `v0.13.0` tag points at (see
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

/** `v0.13.0` of getpaseo/paseo. */
const COMMIT = "d34d17a9072149320ace35ec2a2e5c7dcd992cb3";
const FILES: Readonly<Record<string, string>> = {
  "components/markdown/source.ts":
    "2560735bf882cbaaaca16b093a30b23a05614ceccf47ab04c615fcb272954f83",
  "components/markdown/html.ts": "acd338bddb5fad4ab7ea926049ad479cc2514e29bc5a4a3453aab07c9c0d9106",
  "assistant-file-links/parse.ts":
    "76030cad24a3a27f35d52e02ebf8fe79ee71ddd5957dcf0825b0928841d4c2da",
  "assistant-file-links/extensions.ts":
    "7788cc8240b69d350d45604cee7ec63dcbd39f2877918cf89b07be088fea6693",
  "utils/path.ts": "c6f480cb78071a64a618b428fab1d9dc630eca901244ec8473efa5d2c54ee3e2",
};
/** The app's `@/` alias, resolved by hand. The `assistant-file-links` index pulls in React. */
const ALIASES: Readonly<Record<string, string>> = {
  '"@/assistant-file-links"': '"../../assistant-file-links/parse"',
  '"@/assistant-file-links/extensions"': '"../../assistant-file-links/extensions"',
  '"@/utils/path"': '"../utils/path"',
};

const HERE = dirname(fileURLToPath(import.meta.url));
const ORIGINALS = join(HERE, "paseo-0.13.0", "src");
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

/** Paseo 0.13.0's `prepareMarkdownSource`, exactly as the app runs it. */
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
