/**
 * Local neural speech through `kokoro` (kokoro-cli): the sentence goes in on
 * stdin, a WAV comes out to a temporary file, and the bytes go back to the app
 * to play. Nothing here plays audio on the daemon.
 *
 * `kokoro speak` uses a running local `kokoro serve` daemon when one is
 * listening (`--service auto`, its default) and falls back to embedded ONNX
 * inference otherwise, so no background service is required.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, constants, readFile, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import type { SpeechVoice } from "../shared/herald";
import { speakable, type RenderedSpeech, type RenderOptions } from "./say";

/** Where a user install puts `kokoro`, for a daemon started with a bare PATH. */
const EXTRA_BIN_DIRS = ["/usr/local/bin", "/opt/homebrew/bin"];

const VOICES_TIMEOUT_MS = 20_000;
const RENDER_TIMEOUT_MS = 30_000;

const LANG_PREFIX: Record<string, { label: string; cliLang: string }> = {
  a: { label: "en_US", cliLang: "en-us" },
  b: { label: "en_GB", cliLang: "en-gb" },
  e: { label: "es", cliLang: "es" },
  f: { label: "fr", cliLang: "fr-fr" },
  h: { label: "hi", cliLang: "hi" },
  i: { label: "it", cliLang: "it" },
  j: { label: "ja", cliLang: "ja" },
  p: { label: "pt_BR", cliLang: "pt-br" },
  z: { label: "zh", cliLang: "cmn" },
};

const GENDER_PREFIX: Record<string, string> = {
  f: "female",
  m: "male",
};

/**
 * Find the `kokoro` binary, checking `KOKORO_BIN`, `PATH`, `~/.local/bin`,
 * `/usr/local/bin`, and `/opt/homebrew/bin`.
 */
export async function findKokoro(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const explicit = env.KOKORO_BIN?.trim();
  const onPath = (env.PATH ?? "").split(delimiter).filter((dir) => dir !== "");
  const candidates = [
    ...(explicit === undefined || explicit === "" ? [] : [explicit]),
    ...[...onPath, join(homedir(), ".local", "bin"), ...EXTRA_BIN_DIRS].map((dir) => join(dir, "kokoro")),
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory; try the next one.
    }
  }
  return null;
}

export async function kokoroAvailable(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return (await findKokoro(env)) !== null;
}

/** The `--lang` flag for a Kokoro voice id (e.g. `bm_george` → `en-gb`), or null when unknown. */
export function kokoroLangForVoice(voice: string): string | null {
  const trimmed = voice.trim();
  if (trimmed.length < 2 || trimmed[2] !== "_") return null;
  return LANG_PREFIX[trimmed[0] ?? ""]?.cliLang ?? null;
}

/** Readable locale and gender for the picker detail column (e.g. `am_michael` → `en_US · male`). */
export function kokoroVoiceDetail(voice: string): string {
  const trimmed = voice.trim();
  if (trimmed.length < 2 || trimmed[2] !== "_") return "";
  const lang = LANG_PREFIX[trimmed[0] ?? ""]?.label;
  const gender = GENDER_PREFIX[trimmed[1] ?? ""];
  if (lang !== undefined && gender !== undefined) return `${lang} · ${gender}`;
  return lang ?? gender ?? "";
}

/** Parse `kokoro voices --json` (or newline-separated voice ids as a fallback). */
export function parseKokoroVoices(output: string): SpeechVoice[] {
  const trimmed = output.trim();
  if (trimmed === "") return [];
  let names: string[] = [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { voices?: unknown }).voices)) {
      names = (parsed as { voices: unknown[] }).voices.filter((v): v is string => typeof v === "string");
    }
  } catch {
    names = trimmed
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  }
  return names
    .map((name) => name.trim())
    .filter((name) => name !== "")
    .map((name) => ({ name, lang: kokoroVoiceDetail(name) }));
}

export function kokoroArguments(options: RenderOptions, outFile: string): string[] {
  const args = ["speak", "-o", outFile, "-f", "wav"];
  const voice = options.voice.trim();
  if (voice !== "") {
    args.push("-v", voice);
    const lang = kokoroLangForVoice(voice);
    if (lang !== null) args.push("--lang", lang);
  }
  if (options.rate !== 1) args.push("--speed", String(options.rate));
  return args;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(bin: string, args: string[], input: string | null, timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`kokoro did not finish within ${timeoutMs / 1000} seconds`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (input === null) child.stdin.end();
    else child.stdin.end(input, "utf8");
  });
}

export async function listKokoroVoices(): Promise<SpeechVoice[]> {
  const bin = await findKokoro();
  if (bin === null) return [];
  const result = await run(bin, ["voices", "--json"], null, VOICES_TIMEOUT_MS);
  if (result.code !== 0) {
    throw new Error(`kokoro voices failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  return parseKokoroVoices(result.stdout);
}

export async function renderWithKokoro(text: string, options: RenderOptions): Promise<RenderedSpeech> {
  const bin = await findKokoro();
  if (bin === null) throw new Error("`kokoro` is not installed on the daemon.");
  const spoken = speakable(text);
  if (spoken === "") throw new Error("There is nothing to say.");
  const outFile = join(tmpdir(), `herald-kokoro-${randomUUID()}.wav`);
  try {
    const result = await run(bin, kokoroArguments(options, outFile), `${spoken}\n`, RENDER_TIMEOUT_MS);
    if (result.code !== 0) {
      throw new Error(`kokoro failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    }
    const bytes = await readFile(outFile);
    return { mimeType: "audio/wav", base64: bytes.toString("base64") };
  } finally {
    await unlink(outFile).catch(() => {});
  }
}
