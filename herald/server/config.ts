/**
 * The daemon's own file: `$PASEO_HOME/plugin-data/herald/config.json`. It holds
 * what the hooks act on — which events get a summary and which model writes
 * it — and nothing the app only draws.
 *
 * Read on every event rather than cached: a save from the settings screen has
 * to take effect on the next event, and the file is a few hundred bytes.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  ANNOUNCE_KEYS,
  DEFAULT_ANNOUNCE,
  DEFAULT_CLEANUP,
  DEFAULT_CONFIG,
  DEFAULT_SUBAGENTS,
  DEFAULT_SUMMARIZER,
  DEFAULT_SUMMARIZER_FALLBACKS,
  DEFAULT_SUMMARY_PROMPT,
  FallbackProvidersSchema,
  HeraldConfigPatchSchema,
  HeraldConfigSchema,
  ProviderModelSchema,
  ReadHeraldConfigSchema,
  SummarizerTimeoutSchema,
  type HeraldConfig,
  type HeraldConfigPatch,
} from "../shared/herald";
import { dataPath } from "./data-dir";

function configPath(): string {
  return dataPath("config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Formats the first Zod issue as a single Unicode-scrubbed line capped at 160 chars. */
export function formatBoundedIssue(error: {
  issues?: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey>; message?: string }>;
}): string {
  const first = error.issues?.[0];
  const pathText = first?.path && first.path.length > 0 ? first.path.map(String).join(".") : "config";
  const raw = `${pathText}: ${first?.message ?? "invalid value"}`;
  const cleaned = raw
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, "")
    .replace(/ {2,}/g, " ")
    .trim();
  return cleaned.length <= 160 ? cleaned : `${cleaned.slice(0, 159)}…`;
}

function recoverPartialConfig(json: Record<string, unknown>): {
  config: HeraldConfig;
  invalidFields: string[];
} {
  const invalidFields: string[] = [];

  const announce = { ...DEFAULT_ANNOUNCE };
  if (isRecord(json.announce)) {
    for (const key of ANNOUNCE_KEYS) {
      if (!(key in json.announce)) continue;
      const value = json.announce[key];
      if (typeof value === "boolean") announce[key] = value;
      else invalidFields.push(`announce.${key}`);
    }
  } else if ("announce" in json) {
    invalidFields.push("announce");
  }

  const subagents = { ...DEFAULT_SUBAGENTS };
  if (isRecord(json.subagents)) {
    if ("announce" in json.subagents) {
      if (typeof json.subagents.announce === "boolean") subagents.announce = json.subagents.announce;
      else invalidFields.push("subagents.announce");
    }
  } else if ("subagents" in json) {
    invalidFields.push("subagents");
  }

  const cleanup = { ...DEFAULT_CLEANUP };
  if (isRecord(json.cleanup)) {
    if ("deleteHelpers" in json.cleanup) {
      if (typeof json.cleanup.deleteHelpers === "boolean") cleanup.deleteHelpers = json.cleanup.deleteHelpers;
      else invalidFields.push("cleanup.deleteHelpers");
    }
  } else if ("cleanup" in json) {
    invalidFields.push("cleanup");
  }

  const summarizer = {
    provider: DEFAULT_SUMMARIZER.provider,
    fallbackProviders: [...DEFAULT_SUMMARIZER_FALLBACKS],
    inheritMetadataProviders: DEFAULT_SUMMARIZER.inheritMetadataProviders,
    timeoutMs: DEFAULT_SUMMARIZER.timeoutMs,
    prompt: DEFAULT_SUMMARY_PROMPT,
  };
  if ("summarizer" in json && !isRecord(json.summarizer)) {
    // Non-object summarizer suppresses dispatch rather than reverting to Claude Haiku.
    summarizer.provider = "";
    summarizer.fallbackProviders = [];
    invalidFields.push("summarizer");
  } else if (isRecord(json.summarizer)) {
    if ("timeoutMs" in json.summarizer) {
      const parsedTimeout = SummarizerTimeoutSchema.safeParse(json.summarizer.timeoutMs);
      if (parsedTimeout.success) summarizer.timeoutMs = parsedTimeout.data;
      else invalidFields.push("summarizer.timeoutMs");
    }
    if ("prompt" in json.summarizer) {
      if (typeof json.summarizer.prompt === "string") summarizer.prompt = json.summarizer.prompt;
      else invalidFields.push("summarizer.prompt");
    }
    if ("provider" in json.summarizer) {
      const parsedProvider = ProviderModelSchema.safeParse(json.summarizer.provider);
      if (parsedProvider.success) {
        summarizer.provider = parsedProvider.data;
      } else {
        // Summaries are paused (provider ""), but the saved fallback list is
        // kept, so choosing a new primary does not save it back empty.
        summarizer.provider = "";
        invalidFields.push("summarizer.provider");
      }
    }
    if ("inheritMetadataProviders" in json.summarizer) {
      if (typeof json.summarizer.inheritMetadataProviders === "boolean") {
        summarizer.inheritMetadataProviders = json.summarizer.inheritMetadataProviders;
      } else {
        invalidFields.push("summarizer.inheritMetadataProviders");
      }
    }
    if ("fallbackProviders" in json.summarizer) {
      const parsedFallbacks = FallbackProvidersSchema.safeParse(json.summarizer.fallbackProviders);
      if (!parsedFallbacks.success) {
        summarizer.fallbackProviders = [];
        invalidFields.push("summarizer.fallbackProviders");
      } else {
        summarizer.fallbackProviders = [...parsedFallbacks.data];
      }
    }
  }

  const config = ReadHeraldConfigSchema.parse({ summarizer, announce, subagents, cleanup });
  return { config, invalidFields };
}

/**
 * A missing file is the normal first run and yields the defaults. When a saved
 * JSON object fails strict validation, each section and field is recovered
 * independently so valid announcement/cleanup preferences are preserved. An
 * explicitly invalid `summarizer.provider` (or non-object `summarizer`) always
 * suppresses model dispatch (`provider: ""`, `fallbackProviders: []`).
 */
export async function readHeraldConfig(): Promise<HeraldConfig> {
  let raw: string;
  try {
    raw = await readFile(configPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(DEFAULT_CONFIG);
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    const detail = formatBoundedIssue({
      issues: [{ path: ["json"], message: error instanceof Error ? error.message : String(error) }],
    });
    console.error(`[herald] ${configPath()} is not JSON, using defaults (${detail})`);
    return structuredClone(DEFAULT_CONFIG);
  }
  const parsed = HeraldConfigSchema.safeParse(json);
  if (!parsed.success) {
    if (isRecord(json)) {
      const { config, invalidFields } = recoverPartialConfig(json);
      const summary = invalidFields.length > 0 ? invalidFields.join(", ") : "unknown fields";
      const suppression = config.summarizer.provider === "" ? "suppressing summaries while " : "";
      console.warn(
        `[herald] ignoring invalid ${summary} in ${configPath()}; ${suppression}keeping other saved settings (${formatBoundedIssue(parsed.error)})`,
      );
      return config;
    }
    console.error(`[herald] ${configPath()} is invalid, using defaults (${formatBoundedIssue(parsed.error)})`);
    return structuredClone(DEFAULT_CONFIG);
  }
  return parsed.data;
}

/**
 * Merges `patch` into the saved config and writes the result. Fields the
 * patch leaves out keep their saved values.
 */
let writes: Promise<unknown> = Promise.resolve();

export function writeHeraldConfig(patch: HeraldConfigPatch): Promise<HeraldConfig> {
  // One write at a time, so two patches that arrive together are both merged.
  const run = writes.then(() => mergeAndWrite(patch));
  writes = run.catch(() => undefined);
  return run;
}

async function mergeAndWrite(patch: HeraldConfigPatch): Promise<HeraldConfig> {
  const parsedPatch = HeraldConfigPatchSchema.parse(patch);
  const current = await readHeraldConfig();
  const merged = {
    summarizer: { ...current.summarizer, ...(parsedPatch.summarizer ?? {}) },
    announce: { ...current.announce, ...(parsedPatch.announce ?? {}) },
    subagents: { ...current.subagents, ...(parsedPatch.subagents ?? {}) },
    cleanup: { ...current.cleanup, ...(parsedPatch.cleanup ?? {}) },
  };
  const parsed = ReadHeraldConfigSchema.parse(merged);
  const path = configPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  return parsed;
}
