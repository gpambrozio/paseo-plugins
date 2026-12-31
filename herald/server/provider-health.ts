/**
 * Built-in Paseo provider health checks, `metadataGeneration.providers` tail
 * inheritance, and short in-memory failure cooldowns so a broken or hanging
 * summarizer pool is skipped or moved to the back instead of stalling Herald's
 * queue on every event.
 */
import { normalizeProviderModel } from "../shared/herald";
import type {
  DaemonConfigResult,
  PaseoApi,
  ProviderAvailabilityResult,
  ProviderUsageResult,
} from "./host-types";

export type SummarizerFailureKind =
  | "auth"
  | "quota"
  | "timeout"
  | "empty"
  | "unavailable"
  | "error"
  | "terminal";

export const PROVIDER_COOLDOWN_MS = 5 * 60_000;
export const MODEL_COOLDOWN_MS = 2 * 60_000;
export const PREFLIGHT_CACHE_MS = 30_000;
export const MAX_PASEO_METADATA_FALLBACKS = 8;

export interface ProviderHealthSnapshot {
  /** Provider IDs that `paseo.providers.listAvailable()` reports unavailable. */
  unavailable: Map<string, string>;
  /** Provider IDs that usage reports mark unavailable, errored, expired, or exhausted. */
  degraded: Map<string, string>;
}

export interface ProviderHealthOptions {
  now?: () => number;
  providerCooldownMs?: number;
  modelCooldownMs?: number;
  preflightCacheMs?: number;
}

interface CooldownEntry {
  until: number;
  kind: SummarizerFailureKind;
  reason: string;
}

/** Provider ID before the first `/` (e.g. `claude` in `claude/claude-haiku-4-5`). */
export function providerIdOf(providerModel: string): string {
  const slash = providerModel.indexOf("/");
  return slash > 0 ? providerModel.slice(0, slash) : providerModel;
}

function usageProblemSummary(entry: Record<string, unknown>): string | null {
  const problem = entry.problem;
  if (typeof problem !== "object" || problem === null || Array.isArray(problem)) return null;
  const kind = (problem as Record<string, unknown>).kind;
  return typeof kind === "string" && kind.trim() !== "" ? kind.trim() : "problem";
}

function exhaustedWindowReason(
  windows: ProviderUsageResult["providers"][number]["windows"],
): string | null {
  for (const window of windows) {
    if (typeof window.remainingPct === "number" && window.remainingPct <= 0) {
      return `quota exhausted (${window.shortLabel ?? window.label})`;
    }
    if (typeof window.usedPct === "number" && window.usedPct >= 100) {
      return `quota exhausted (${window.shortLabel ?? window.label})`;
    }
  }
  return null;
}

function extractAvailableResult(
  result: ProviderAvailabilityResult,
  unavailable: Map<string, string>,
): void {
  for (const entry of result.providers) {
    if (!entry.available) {
      unavailable.set(entry.provider, entry.error?.trim() || "provider unavailable");
    }
  }
}

function extractUsageResult(
  result: ProviderUsageResult,
  degraded: Map<string, string>,
): void {
  for (const entry of result.providers) {
    const problem = usageProblemSummary(entry as unknown as Record<string, unknown>);
    if (problem !== null) {
      degraded.set(entry.providerId, problem);
      continue;
    }
    // "error" means the usage itself could not be read (a timeout, say), not
    // that the provider is broken, so it leaves the provider where it is.
    if (entry.status === "unavailable") {
      degraded.set(entry.providerId, entry.error?.trim() || entry.status);
      continue;
    }
    const exhausted = exhaustedWindowReason(entry.windows);
    if (exhausted !== null) {
      degraded.set(entry.providerId, exhausted);
    }
  }
}

const PROVIDER_ID_RE = /^[^\s/]+$/;

/**
 * The provider's default model, for a `metadataGeneration.providers` entry
 * that names no model (the model is optional there). Null when the provider
 * lists no default, or its models cannot be listed.
 */
async function defaultModelOf(paseo: PaseoApi, provider: string): Promise<string | null> {
  const listModels = paseo.providers?.listModels;
  if (typeof listModels !== "function") return null;
  try {
    const result = await listModels.call(paseo.providers, provider as Parameters<typeof listModels>[0]);
    const models = result?.models ?? [];
    const chosen = models.find((model) => model.isDefault === true) ?? models.find((model) => model.isSelectable !== false);
    return chosen?.id?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Extracts valid `provider/model` tail candidates from Paseo's built-in
 * `metadataGeneration.providers` config. An entry without a model uses that
 * provider's default model. Fails open when `config.get()` is absent or rejects.
 *
 * Only called when `summarizer.inheritMetadataProviders` is on.
 */
export async function readPaseoFallbackProviders(paseo: PaseoApi): Promise<string[]> {
  const getConfig = paseo.config?.get;
  if (typeof getConfig !== "function") return [];
  let response: DaemonConfigResult;
  try {
    response = await getConfig.call(paseo.config);
  } catch {
    return [];
  }
  const entries = response?.config?.metadataGeneration?.providers;
  if (!Array.isArray(entries)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (result.length >= MAX_PASEO_METADATA_FALLBACKS) break;
    if (!entry || typeof entry.provider !== "string") continue;
    const providerId = entry.provider.trim();
    let model: string | null = typeof entry.model === "string" ? entry.model.trim() : null;
    if (model === null || model === "") {
      if (!PROVIDER_ID_RE.test(providerId)) continue;
      model = await defaultModelOf(paseo, providerId);
      if (model === null) continue;
    }
    const normalized = normalizeProviderModel(`${providerId}/${model}`);
    if (normalized === null || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

/**
 * Merges the base chain with optional Paseo `metadataGeneration.providers`
 * entries without dropping configured items or adding duplicates.
 */
export function mergeCandidateChains(
  baseChain: readonly string[],
  paseoTail: readonly string[],
): string[] {
  const merged = [...baseChain];
  const seen = new Set<string>(baseChain);
  for (const candidate of paseoTail) {
    const normalized = normalizeProviderModel(candidate);
    if (normalized === null || seen.has(normalized)) continue;
    seen.add(normalized);
    merged.push(normalized);
  }
  return merged;
}

export class ProviderHealthTracker {
  private readonly now: () => number;
  private readonly providerCooldownMs: number;
  private readonly modelCooldownMs: number;
  private readonly preflightCacheMs: number;
  private readonly providerCooldowns = new Map<string, CooldownEntry>();
  private readonly modelCooldowns = new Map<string, CooldownEntry>();
  private preflightCache: { at: number; snapshot: ProviderHealthSnapshot } | null = null;
  private loggedPreflight = new Map<string, number>();

  constructor(options: ProviderHealthOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.providerCooldownMs = options.providerCooldownMs ?? PROVIDER_COOLDOWN_MS;
    this.modelCooldownMs = options.modelCooldownMs ?? MODEL_COOLDOWN_MS;
    this.preflightCacheMs = options.preflightCacheMs ?? PREFLIGHT_CACHE_MS;
  }

  reset(): void {
    this.providerCooldowns.clear();
    this.modelCooldowns.clear();
    this.preflightCache = null;
    this.loggedPreflight.clear();
  }

  recordSuccess(providerModel: string): void {
    const pid = providerIdOf(providerModel);
    this.modelCooldowns.delete(providerModel);
    this.providerCooldowns.delete(pid);
    this.loggedPreflight.delete(providerModel);
  }

  recordFailure(providerModel: string, kind: SummarizerFailureKind, reason: string): void {
    if (kind === "terminal") return;
    const at = this.now();
    if (kind === "auth" || kind === "quota" || kind === "unavailable") {
      this.providerCooldowns.set(providerIdOf(providerModel), {
        until: at + this.providerCooldownMs,
        kind,
        reason,
      });
      return;
    }
    this.modelCooldowns.set(providerModel, {
      until: at + this.modelCooldownMs,
      kind,
      reason,
    });
  }

  private activeCooldown(providerModel: string, at: number): CooldownEntry | null {
    const pid = providerIdOf(providerModel);
    const providerEntry = this.providerCooldowns.get(pid);
    if (providerEntry !== undefined) {
      if (providerEntry.until > at) return providerEntry;
      this.providerCooldowns.delete(pid);
    }
    const modelEntry = this.modelCooldowns.get(providerModel);
    if (modelEntry !== undefined) {
      if (modelEntry.until > at) return modelEntry;
      this.modelCooldowns.delete(providerModel);
    }
    return null;
  }

  async inspectProviderHealth(paseo: PaseoApi): Promise<ProviderHealthSnapshot> {
    const at = this.now();
    if (this.preflightCache !== null && at - this.preflightCache.at < this.preflightCacheMs) {
      return this.preflightCache.snapshot;
    }
    const unavailable = new Map<string, string>();
    const degraded = new Map<string, string>();
    const listAvailable = paseo.providers?.listAvailable;
    const listUsage = paseo.providers?.listUsage;

    const tasks: Array<Promise<void>> = [];
    if (typeof listAvailable === "function") {
      tasks.push(
        listAvailable
          .call(paseo.providers)
          .then((result) => extractAvailableResult(result, unavailable))
          .catch(() => {}),
      );
    }
    if (typeof listUsage === "function") {
      tasks.push(
        listUsage
          .call(paseo.providers)
          .then((result) => extractUsageResult(result, degraded))
          .catch(() => {}),
      );
    }
    if (tasks.length > 0) await Promise.all(tasks);

    const snapshot: ProviderHealthSnapshot = { unavailable, degraded };
    this.preflightCache = { at, snapshot };
    return snapshot;
  }

  shouldLogPreflight(providerModel: string, reason: string): boolean {
    const key = `${providerModel}:${reason}`;
    const at = this.now();
    const last = this.loggedPreflight.get(key);
    if (last !== undefined && at - last < this.providerCooldownMs) return false;
    this.loggedPreflight.set(key, at);
    return true;
  }

  /**
   * Why `candidate` is cooling down right now, or null. A provider-level
   * failure (auth, quota, unavailable) cools the whole provider, so its other
   * models are cooling too.
   */
  cooldownReason(providerModel: string): string | null {
    const cooldown = this.activeCooldown(providerModel, this.now());
    return cooldown === null ? null : `cooldown (${cooldown.kind}): ${cooldown.reason}`;
  }

  /** Why the pre-flight check found `candidate`'s provider unavailable, or null. */
  unavailableReason(providerModel: string, snapshot: ProviderHealthSnapshot): string | null {
    const reason = snapshot.unavailable.get(providerIdOf(providerModel));
    return reason === undefined ? null : `preflight unavailable: ${reason}`;
  }

  /** Why usage reports `candidate`'s provider degraded (expired, exhausted), or null. */
  degradedReason(providerModel: string, snapshot: ProviderHealthSnapshot): string | null {
    return snapshot.degraded.get(providerIdOf(providerModel)) ?? null;
  }
}
