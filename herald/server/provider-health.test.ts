import { describe, expect, it, vi } from "vitest";
import type { PaseoApi } from "./host-types";
import {
  MODEL_COOLDOWN_MS,
  PROVIDER_COOLDOWN_MS,
  ProviderHealthTracker,
  mergeCandidateChains,
  readPaseoFallbackProviders,
} from "./provider-health";

describe("readPaseoFallbackProviders", () => {
  it("extracts valid provider/model entries from metadataGeneration.providers and ignores entries it cannot resolve", async () => {
    const paseo = {
      config: {
        get: vi.fn(async () => ({
          requestId: "r1",
          config: {
            metadataGeneration: {
              providers: [
                { provider: "codex", model: "gpt-6-luna" },
                { provider: "claude" },
                { provider: "antigravity", model: "gemini-4-carbon" },
                { provider: "codex", model: "gpt-6-luna" },
                { provider: "  ", model: "x" },
              ],
            },
          },
        })),
      },
    } as unknown as PaseoApi;

    expect(await readPaseoFallbackProviders(paseo)).toEqual([
      "codex/gpt-6-luna",
      "antigravity/gemini-4-carbon",
    ]);
  });

  it("fails open when config.get is absent or rejects", async () => {
    expect(await readPaseoFallbackProviders({} as PaseoApi)).toEqual([]);
    const rejecting = {
      config: {
        get: vi.fn(async () => {
          throw new Error("RPC unavailable");
        }),
      },
    } as unknown as PaseoApi;
    expect(await readPaseoFallbackProviders(rejecting)).toEqual([]);
  });
});

describe("mergeCandidateChains", () => {
  it("appends unique valid metadataGeneration tail candidates after the explicit chain", () => {
    expect(
      mergeCandidateChains(
        ["codex/gpt-6-luna", "antigravity/gemini-4-carbon"],
        ["antigravity/gemini-4-carbon", "grok/grok-4.7-build-fast", "invalid"],
      ),
    ).toEqual([
      "codex/gpt-6-luna",
      "antigravity/gemini-4-carbon",
      "grok/grok-4.7-build-fast",
    ]);
  });
});

describe("ProviderHealthTracker", () => {
  it("reports unavailable, cooling and usage-degraded providers separately", async () => {
    const tracker = new ProviderHealthTracker({ now: () => 1_000 });
    const paseo = {
      providers: {
        listAvailable: vi.fn(async () => ({
          providers: [
            { provider: "claude-mit", available: false, error: "not signed in" },
            { provider: "claude", available: true },
            { provider: "codex", available: true },
            { provider: "antigravity", available: true },
          ],
          fetchedAt: "now",
          requestId: "r1",
        })),
        listUsage: vi.fn(async () => ({
          requestId: "r2",
          fetchedAt: "now",
          providers: [
            {
              providerId: "claude",
              displayName: "Claude",
              status: "unavailable",
              planLabel: null,
              windows: [],
              error: "OAuth expired",
            },
            {
              providerId: "antigravity",
              displayName: "Antigravity",
              status: "available",
              planLabel: null,
              windows: [{ id: "wk", label: "Weekly", usedPct: 100, remainingPct: 0 }],
            },
            {
              providerId: "codex",
              displayName: "Codex",
              status: "available",
              planLabel: null,
              windows: [{ id: "wk", label: "Weekly", usedPct: 6, remainingPct: 94 }],
            },
          ],
        })),
      },
    } as unknown as PaseoApi;

    const snapshot = await tracker.inspectProviderHealth(paseo);
    expect(tracker.unavailableReason("claude-mit/claude-haiku-4-5", snapshot)).toBe("preflight unavailable: not signed in");
    expect(tracker.unavailableReason("codex/gpt-6-luna", snapshot)).toBeNull();
    expect(tracker.degradedReason("claude/claude-haiku-4-5", snapshot)).toBe("OAuth expired");
    expect(tracker.degradedReason("antigravity/gemini-4-carbon", snapshot)).toBe("quota exhausted (Weekly)");
    expect(tracker.degradedReason("codex/gpt-6-luna", snapshot)).toBeNull();
  });

  it("does not treat usage that could not be read as a degraded provider", async () => {
    const tracker = new ProviderHealthTracker({ now: () => 1_000 });
    const paseo = {
      providers: {
        listUsage: vi.fn(async () => ({
          requestId: "r2",
          fetchedAt: "now",
          providers: [
            { providerId: "claude", displayName: "Claude", status: "error", planLabel: null, windows: [], error: "timed out" },
          ],
        })),
      },
    } as unknown as PaseoApi;
    const snapshot = await tracker.inspectProviderHealth(paseo);
    expect(tracker.degradedReason("claude/claude-haiku-4-5", snapshot)).toBeNull();
  });

  it("uses the provider's default model for a metadata entry that names no model", async () => {
    const listModels = vi.fn(async (provider: string) => ({
      provider,
      fetchedAt: "now",
      requestId: "r",
      models:
        provider === "claude"
          ? [
              { provider, id: "claude-sonnet-4-6", label: "Sonnet" },
              { provider, id: "claude-haiku-4-5", label: "Haiku", isDefault: true },
            ]
          : [],
    }));
    const paseo = {
      providers: { listModels },
      config: {
        get: vi.fn(async () => ({
          requestId: "r1",
          config: {
            metadataGeneration: {
              providers: [{ provider: "claude" }, { provider: "codex" }, { provider: "antigravity", model: "gemini-4-carbon" }],
            },
          },
        })),
      },
    } as unknown as PaseoApi;
    expect(await readPaseoFallbackProviders(paseo)).toEqual([
      "claude/claude-haiku-4-5",
      "antigravity/gemini-4-carbon",
    ]);
  });

  it("cools down provider-level auth/quota failures for 5m and model-level timeout failures for 2m, cleared by success or reset", () => {
    let time = 10_000;
    const tracker = new ProviderHealthTracker({ now: () => time });

    tracker.recordFailure("claude/claude-haiku-4-5", "auth", "OAuth expired");
    // Whole provider `claude` is cooled down, so another Claude model is cooling too.
    expect(tracker.cooldownReason("claude/claude-sonnet-4-6")).toBe("cooldown (auth): OAuth expired");

    // Model-level timeout only cools down that specific model, not sibling models on `codex`.
    tracker.recordFailure("codex/gpt-6-luna", "timeout", "timed out");
    expect(tracker.cooldownReason("codex/gpt-6-luna")).toBe("cooldown (timeout): timed out");
    expect(tracker.cooldownReason("codex/gpt-6.2-sol")).toBeNull();

    // After 2m model cooldown expires while 5m provider cooldown remains active.
    time += MODEL_COOLDOWN_MS + 1;
    expect(tracker.cooldownReason("codex/gpt-6-luna")).toBeNull();
    expect(tracker.cooldownReason("claude/claude-sonnet-4-6")).not.toBeNull();

    // Success clears provider cooldown early.
    tracker.recordSuccess("claude/claude-haiku-4-5");
    expect(tracker.cooldownReason("claude/claude-sonnet-4-6")).toBeNull();

    // Provider cooldown expires naturally after PROVIDER_COOLDOWN_MS.
    tracker.recordFailure("claude/claude-haiku-4-5", "quota", "429");
    time += PROVIDER_COOLDOWN_MS + 1;
    expect(tracker.cooldownReason("claude/claude-haiku-4-5")).toBeNull();

    // reset() clears immediately.
    tracker.recordFailure("claude/claude-haiku-4-5", "unavailable", "offline");
    tracker.reset();
    expect(tracker.cooldownReason("claude/claude-haiku-4-5")).toBeNull();
  });

  it("caches pre-flight probes within preflightCacheMs and fails open on RPC error", async () => {
    let time = 0;
    const listAvailable = vi.fn(async () => {
      throw new Error("boom");
    });
    const listUsage = vi.fn(async () => ({
      requestId: "r1",
      fetchedAt: "now",
      providers: [],
    }));
    const paseo = { providers: { listAvailable, listUsage } } as unknown as PaseoApi;
    const tracker = new ProviderHealthTracker({ now: () => time, preflightCacheMs: 30_000 });

    await tracker.inspectProviderHealth(paseo);
    time += 10_000;
    await tracker.inspectProviderHealth(paseo);
    expect(listAvailable).toHaveBeenCalledTimes(1);
    expect(listUsage).toHaveBeenCalledTimes(1);

    time += 25_000;
    await tracker.inspectProviderHealth(paseo);
    expect(listAvailable).toHaveBeenCalledTimes(2);
    expect(listUsage).toHaveBeenCalledTimes(2);
  });
});
