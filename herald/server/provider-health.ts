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

export interface OrderedCandidates {
  ordered: string[];
  skipped: Array<{ provider: string; reason: string }>;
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
    if (entry.status === "unavailable" || entry.status === "error") {
      degraded.set(entry.providerId, entry.error?.trim() || entry.status);
      continue;
    }
    const exhausted = exhaustedWindowReason(entry.windows);
    if (exhausted !== null) {
      degraded.set(entry.providerId, exhausted);
    }
  }
}

/**
 * Extracts valid `provider/model` tail candidates from Paseo's built-in
 * `metadataGeneration.providers` config. Fails open when `config.get()` is
 * absent or rejects.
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
    if (!entry || typeof entry.provider !== "string" || typeof entry.model !== "string") continue;
    const normalized = normalizeProviderModel(`${entry.provider.trim()}/${entry.model.trim()}`);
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
   * Orders candidates so healthy ones run first in configured priority order.
   * Unavailable providers are skipped unless every candidate is unavailable.
   * Cooled-down or usage-degraded providers move to the back so a broken
   * primary never blocks the queue.
   */
  orderCandidates(
    chain: readonly string[],
    snapshot: ProviderHealthSnapshot,
  ): OrderedCandidates {
    const at = this.now();
    const healthy: string[] = [];
    const degraded: string[] = [];
    const unavailable: string[] = [];
    const skipped: Array<{ provider: string; reason: string }> = [];

    for (const candidate of chain) {
      const pid = providerIdOf(candidate);
      const unavailableReason = snapshot.unavailable.get(pid);
      if (unavailableReason !== undefined) {
        unavailable.push(candidate);
        skipped.push({ provider: candidate, reason: `preflight unavailable: ${unavailableReason}` });
        continue;
      }
      const cooldown = this.activeCooldown(candidate, at);
      if (cooldown !== null) {
        degraded.push(candidate);
        skipped.push({ provider: candidate, reason: `cooldown (${cooldown.kind}): ${cooldown.reason}` });
        continue;
      }
      const usageReason = snapshot.degraded.get(pid);
      if (usageReason !== undefined) {
        degraded.push(candidate);
        skipped.push({ provider: candidate, reason: `preflight: ${usageReason}` });
        continue;
      }
      healthy.push(candidate);
    }

    const ordered = [...healthy, ...degraded];
    if (ordered.length === 0) {
      return { ordered: [...unavailable], skipped };
    }
    return { ordered, skipped };
  }
}
