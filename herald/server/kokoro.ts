/**
 * Local neural speech through `kokoro` (`kokoro-cli`): the sentence goes in on
 * stdin, a WAV comes out to a temporary file, and the bytes go back to the app
 * to play. Nothing here plays audio on the daemon.
 *
 * Requires `kokoro-cli` (`uv tool install kokoro-cli` or `pipx install kokoro-cli`)
 * and one-time model setup (`kokoro setup`, ~121 MB). `kokoroAvailable` checks
 * only for an executable binary rather than running `kokoro voices`, because
 * `kokoro voices` initializes the inference engine and downloads missing models.
 *
 * `kokoro speak` uses a running local `kokoro serve` daemon when one is
 * listening (`--service auto`, its default) and falls back to embedded ONNX
 * inference otherwise, so no background service is required.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, constants, readFile, stat, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import type { SpeechVoice, SpeechVoicesResult } from "../shared/herald";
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

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Find the `kokoro` binary. When `KOKORO_BIN` is set, only that path is
 * checked; otherwise checks `PATH`, `~/.local/bin`, `/usr/local/bin`, and
 * `/opt/homebrew/bin`.
 */
export async function findKokoro(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const explicit = env.KOKORO_BIN?.trim();
  if (explicit !== undefined && explicit !== "") {
    return (await isExecutableFile(explicit)) ? explicit : null;
  }
  const home = env.HOME?.trim() || homedir();
  const onPath = (env.PATH ?? "").split(delimiter).filter((dir) => dir !== "");
  const candidates = [...onPath, join(home, ".local", "bin"), ...EXTRA_BIN_DIRS].map((dir) => join(dir, "kokoro"));
  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) return candidate;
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
  // Always pass --speed so normal rate (1) overrides any persisted `kokoro config --speed`.
  args.push("--speed", String(options.rate));
  return args;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(
  bin: string,
  args: string[],
  input: string | null,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      if (/model not found|downloading/i.test(stderr)) {
        reject(
          new Error(
            `kokoro timed out after ${timeoutMs / 1000} seconds while downloading models. Run \`kokoro setup\` on the daemon first.`,
          ),
        );
      } else {
        reject(new Error(`kokoro did not finish within ${timeoutMs / 1000} seconds.`));
      }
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

export async function listKokoroVoices(env: NodeJS.ProcessEnv = process.env): Promise<SpeechVoice[]> {
  const bin = await findKokoro(env);
  if (bin === null) return [];
  const result = await run(bin, ["voices", "--json"], null, VOICES_TIMEOUT_MS, env);
  if (result.code !== 0) {
    throw new Error(
      `kokoro voices failed (${result.stderr.trim() || `exit ${result.code}`}). Run \`kokoro setup\` on the daemon to download and verify the voice models.`,
    );
  }
  return parseKokoroVoices(result.stdout);
}

/**
 * Checks Kokoro binary availability and optionally lists voices. Keeping
 * `includeVoices: false` avoids invoking `kokoro`, which otherwise downloads
 * missing models on first run.
 */
export async function readKokoroVoices(
  options: { includeVoices?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<SpeechVoicesResult> {
  const env = options.env ?? process.env;
  const available = await kokoroAvailable(env);
  if (!available || options.includeVoices === false) {
    return { available, voices: [] };
  }
  try {
    return { available: true, voices: await listKokoroVoices(env) };
  } catch (error) {
    return {
      available: true,
      voices: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function renderWithKokoro(
  text: string,
  options: RenderOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RenderedSpeech> {
  const bin = await findKokoro(env);
  if (bin === null) throw new Error("`kokoro` is not installed on the daemon.");
  const spoken = speakable(text);
  if (spoken === "") throw new Error("There is nothing to say.");
  const outFile = join(tmpdir(), `herald-kokoro-${randomUUID()}.wav`);
  try {
    const result = await run(bin, kokoroArguments(options, outFile), `${spoken}\n`, RENDER_TIMEOUT_MS, env);
    if (result.code !== 0) {
      throw new Error(`kokoro failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    }
    const bytes = await readFile(outFile);
    return { mimeType: "audio/wav", base64: bytes.toString("base64") };
  } finally {
    await unlink(outFile).catch(() => {});
  }
}
