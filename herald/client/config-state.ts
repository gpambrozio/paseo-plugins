/**
 * Pure state helpers for Settings › Plugins › Herald › Summaries.
 *
 * Kept free of React and async arrows so the logic runs cleanly under both
 * Hermes and unit tests.
 */
import { MAX_SUMMARIZER_FALLBACKS, normalizeProviderModel, type HeraldConfig } from "../shared/herald";

export const SUMMARY_MODEL_REPAIR_HINT =
  "Your saved summary model is invalid, so summaries are paused. Choose a valid summary model above before saving other summary settings.";

export function needsSummaryModelRepair(config: HeraldConfig | null): boolean {
  return config !== null && normalizeProviderModel(config.summarizer.provider) === null;
}

/** Appends a fallback candidate if valid, unique against primary and existing fallbacks, and within the cap. */
export function addFallbackProvider(
  primary: string,
  fallbacks: readonly string[],
  candidate: string,
): string[] {
  const normalized = normalizeProviderModel(candidate);
  if (normalized === null) return [...fallbacks];
  if (fallbacks.length >= MAX_SUMMARIZER_FALLBACKS) return [...fallbacks];
  const normalizedPrimary = normalizeProviderModel(primary);
  if (normalized === normalizedPrimary || fallbacks.includes(normalized)) return [...fallbacks];
  return [...fallbacks, normalized];
}

export function removeFallbackProvider(fallbacks: readonly string[], index: number): string[] {
  if (index < 0 || index >= fallbacks.length) return [...fallbacks];
  return fallbacks.filter((_, itemIndex) => itemIndex !== index);
}

export function moveFallbackProvider(
  fallbacks: readonly string[],
  index: number,
  direction: -1 | 1,
): string[] {
  const target = index + direction;
  if (index < 0 || index >= fallbacks.length || target < 0 || target >= fallbacks.length) {
    return [...fallbacks];
  }
  const next = [...fallbacks];
  const current = next[index];
  const swap = next[target];
  if (current === undefined || swap === undefined) return [...fallbacks];
  next[index] = swap;
  next[target] = current;
  return next;
}

export function availableFallbackOptions<T extends { value: string }>(
  primary: string,
  fallbacks: readonly string[],
  options: readonly T[],
): T[] {
  const taken = new Set<string>(fallbacks);
  const normalizedPrimary = normalizeProviderModel(primary);
  if (normalizedPrimary !== null) taken.add(normalizedPrimary);
  return options.filter((option) => option.value !== "" && !taken.has(option.value));
}

export type ConfigSaveResult =
  | { ok: true; stale: false }
  | { ok: false; stale: false; error: string }
  | { ok: null; stale: true };

/**
 * Tracks the last config known to be persisted on the daemon, rolling back
 * optimistic UI updates when a write fails while ignoring stale completions
 * from superseded saves.
 */
export class ConfigSaveTracker {
  private persisted: HeraldConfig | null = null;
  private sequence = 0;
  private queue: Promise<void> = Promise.resolve();

  loaded(config: HeraldConfig): HeraldConfig {
    this.persisted = config;
    return config;
  }

  lastPersisted(): HeraldConfig | null {
    return this.persisted;
  }

  save(
    next: HeraldConfig,
    write: (config: HeraldConfig) => Promise<HeraldConfig>,
    apply: (config: HeraldConfig) => void,
  ): Promise<ConfigSaveResult> {
    const token = ++this.sequence;
    apply(next);
    const self = this;
    const run = this.queue.then(async function executeSave(): Promise<ConfigSaveResult> {
      try {
        const saved = await write(next);
        self.persisted = saved;
        if (token !== self.sequence) return { ok: null, stale: true };
        apply(saved);
        return { ok: true, stale: false };
      } catch (caught) {
        if (token !== self.sequence) return { ok: null, stale: true };
        if (self.persisted !== null) apply(self.persisted);
        return {
          ok: false,
          stale: false,
          error: caught instanceof Error ? caught.message : String(caught),
        };
      }
    });
    this.queue = run.then(
      function () {},
      function () {},
    );
    return run;
  }
}
