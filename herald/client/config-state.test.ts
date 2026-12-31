import { describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG, type HeraldConfig } from "../shared/herald";
import {
  ConfigSaveTracker,
  SUMMARY_MODEL_REPAIR_HINT,
  addFallbackProvider,
  availableFallbackOptions,
  configPatch,
  moveFallbackProvider,
  needsSummaryModelRepair,
  removeFallbackProvider,
} from "./config-state";

function makeConfig(provider: string, finished = true): HeraldConfig {
  return {
    ...DEFAULT_CONFIG,
    summarizer: { ...DEFAULT_CONFIG.summarizer, provider, fallbackProviders: [] },
    announce: { ...DEFAULT_CONFIG.announce, finished },
  };
}

describe("fallback provider list helpers", () => {
  it("adds, deduplicates, caps, reorders, and removes fallback models", () => {
    expect(addFallbackProvider("codex/gpt-6-luna", [], "codex/gpt-6-luna")).toEqual([]);
    expect(addFallbackProvider("codex/gpt-6-luna", [], "antigravity/gemini-4-carbon")).toEqual([
      "antigravity/gemini-4-carbon",
    ]);
    expect(
      addFallbackProvider("codex/gpt-6-luna", ["antigravity/gemini-4-carbon"], "antigravity/gemini-4-carbon"),
    ).toEqual(["antigravity/gemini-4-carbon"]);
    expect(addFallbackProvider("codex/gpt-6-luna", [], "invalid")).toEqual([]);

    const reordered = moveFallbackProvider(["a/1", "b/2", "c/3"], 2, -1);
    expect(reordered).toEqual(["a/1", "c/3", "b/2"]);
    expect(moveFallbackProvider(reordered, 0, -1)).toEqual(reordered);
    expect(removeFallbackProvider(reordered, 1)).toEqual(["a/1", "b/2"]);

    expect(
      availableFallbackOptions("a/1", ["b/2"], [
        { value: "a/1" },
        { value: "b/2" },
        { value: "c/3" },
        { value: "" },
      ]),
    ).toEqual([{ value: "c/3" }]);
  });
});

describe("needsSummaryModelRepair", () => {
  it("flags empty and malformed primaries while accepting valid selections and null", () => {
    expect(needsSummaryModelRepair(null)).toBe(false);
    expect(needsSummaryModelRepair(makeConfig("claude/claude-haiku-4-5"))).toBe(false);
    expect(needsSummaryModelRepair(makeConfig(""))).toBe(true);
    expect(needsSummaryModelRepair(makeConfig("   "))).toBe(true);
    expect(needsSummaryModelRepair(makeConfig("claude-haiku"))).toBe(true);
    expect(SUMMARY_MODEL_REPAIR_HINT).toContain("valid summary model");
  });
});

describe("ConfigSaveTracker", () => {
  it("rolls back optimistic updates when a write fails", async () => {
    const tracker = new ConfigSaveTracker();
    const initial = makeConfig("", false);
    const attempt = makeConfig("", true);
    let shown: HeraldConfig = tracker.loaded(initial);

    const result = await tracker.save(
      attempt, {},
      vi.fn(async () => {
        throw new Error('Expected "provider/model" format');
      }),
      (next) => {
        shown = next;
      },
    );

    expect(result).toEqual({
      ok: false,
      stale: false,
      error: 'Expected "provider/model" format',
    });
    expect(shown).toBe(initial);
    expect(shown.announce.finished).toBe(false);
    expect(tracker.lastPersisted()).toBe(initial);
  });

  it("persists a repaired summary model and ignores stale rejections from older saves", async () => {
    const tracker = new ConfigSaveTracker();
    const initial = makeConfig("", false);
    let shown: HeraldConfig = tracker.loaded(initial);

    let rejectFirst: (error: Error) => void = () => {};
    const first = tracker.save(
      makeConfig("", true), {},
      () =>
        new Promise<HeraldConfig>((_resolve, reject) => {
          rejectFirst = reject;
        }),
      (next) => {
        shown = next;
      },
    );
    await Promise.resolve();

    const repaired = makeConfig("codex/gpt-5.1-codex-mini", false);
    const second = tracker.save(
      repaired, {},
      vi.fn(async () => repaired),
      (next) => {
        shown = next;
      },
    );

    rejectFirst(new Error("old failure"));
    expect(await first).toEqual({ ok: null, stale: true });
    expect(await second).toEqual({ ok: true, stale: false });
    expect(needsSummaryModelRepair(shown)).toBe(false);
    expect(shown).toBe(repaired);
    expect(tracker.lastPersisted()).toBe(repaired);
  });

  it("serializes writes and rolls back to a succeeded earlier repair when a queued toggle fails", async () => {
    const tracker = new ConfigSaveTracker();
    const initial = makeConfig("", false);
    let shown: HeraldConfig = tracker.loaded(initial);

    const started: string[] = [];
    let resolveFirst: (cfg: HeraldConfig) => void = () => {};
    let rejectSecond: (error: Error) => void = () => {};

    const repaired = makeConfig("codex/gpt-5.1-codex-mini", false);
    const toggled = makeConfig("codex/gpt-5.1-codex-mini", true);

    const first = tracker.save(
      repaired, {},
      () => {
        started.push("save1");
        return new Promise<HeraldConfig>((resolve) => {
          resolveFirst = resolve;
        });
      },
      (next) => {
        shown = next;
      },
    );
    await Promise.resolve();
    expect(started).toEqual(["save1"]);

    const second = tracker.save(
      toggled, {},
      () => {
        started.push("save2");
        return new Promise<HeraldConfig>((_resolve, reject) => {
          rejectSecond = reject;
        });
      },
      (next) => {
        shown = next;
      },
    );
    await Promise.resolve();
    expect(started).toEqual(["save1"]);

    resolveFirst(repaired);
    expect(await first).toEqual({ ok: null, stale: true });
    await vi.waitFor(() => {
      expect(started).toEqual(["save1", "save2"]);
    });

    rejectSecond(new Error("disk write failed"));
    expect(await second).toEqual({ ok: false, stale: false, error: "disk write failed" });
    expect(shown).toBe(repaired);
    expect(tracker.lastPersisted()).toBe(repaired);
    expect(needsSummaryModelRepair(shown)).toBe(false);
    expect(shown.announce.finished).toBe(false);
  });
});

describe("configPatch", () => {
  it("sends only the fields that changed from the config the edit was made from", () => {
    const base = makeConfig("claude/claude-haiku-4-5", true);
    expect(configPatch(base, { ...base, announce: { ...base.announce, finished: false } })).toEqual({
      announce: { finished: false },
    });
    expect(
      configPatch(base, { ...base, summarizer: { ...base.summarizer, fallbackProviders: ["codex/gpt-6-luna"] } }),
    ).toEqual({ summarizer: { fallbackProviders: ["codex/gpt-6-luna"] } });
    expect(configPatch(base, base)).toEqual({});
  });
});
