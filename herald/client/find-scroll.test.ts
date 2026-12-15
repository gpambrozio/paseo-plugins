import { describe, expect, it } from "vitest";

import {
  buildRowLayoutSignature,
  computeMatchScrollY,
  createFindScrollTracker,
  estimateOccurrenceRect,
  locateMatchInLines,
  type TextLineLayout,
} from "./find-scroll";
import type { CardTexts, FindMatch } from "./find";

function texts(overrides: Partial<CardTexts> = {}): CardTexts {
  return {
    reason: "Question",
    title: "Workspace",
    subtitle: "Agent subtitle",
    headline: "Headline text",
    detail: "Detail text",
    summary: "Summary sentence.",
    summaryError: null,
    ...overrides,
  };
}

function match(overrides: Partial<FindMatch> = {}): FindMatch {
  return {
    index: 0,
    agentId: "a1",
    field: "detail",
    start: 0,
    end: 5,
    ...overrides,
  };
}

describe("locateMatchInLines", () => {
  it("finds the exact line box for each occurrence across wrapped and newline-separated lines", () => {
    const text = "First line\nSecond line with alpha\n\nFourth line with alpha";
    const lines: TextLineLayout[] = [
      { text: "First line", y: 0, height: 18 },
      { text: "Second line with alpha", y: 18, height: 18 },
      { text: "", y: 36, height: 18 },
      { text: "Fourth line with alpha", y: 54, height: 18 },
    ];

    const firstStart = text.indexOf("alpha");
    const secondStart = text.lastIndexOf("alpha");
    expect(locateMatchInLines(text, lines, firstStart, firstStart + 5)).toEqual({ y: 18, height: 18 });
    expect(locateMatchInLines(text, lines, secondStart, secondStart + 5)).toEqual({ y: 54, height: 18 });
  });

  it("spans multiple lines when a match wraps across a line break", () => {
    const text = "alpha beta gamma";
    const lines: TextLineLayout[] = [
      { text: "alpha ", y: 0, height: 20 },
      { text: "beta gamma", y: 20, height: 20 },
    ];
    expect(locateMatchInLines(text, lines, 0, 10)).toEqual({ y: 0, height: 40 });
  });
});

describe("estimateOccurrenceRect", () => {
  it("keeps single-line fields at their top and distributes offsets down tall multi-line fields", () => {
    expect(estimateOccurrenceRect({ y: 100, height: 18 }, "short alpha", 6, "detail")).toEqual({
      y: 100,
      height: 18,
    });

    const longText = "x".repeat(1000);
    const top = estimateOccurrenceRect({ y: 100, height: 1000 }, longText, 0, "detail");
    const middle = estimateOccurrenceRect({ y: 100, height: 1000 }, longText, 500, "detail");
    const bottom = estimateOccurrenceRect({ y: 100, height: 1000 }, longText, 980, "detail");
    expect(top.y).toBe(100);
    expect(middle.y).toBeGreaterThan(500);
    expect(bottom.y).toBeGreaterThan(1000);
    expect(bottom.y).toBeLessThanOrEqual(1082);
  });
});

describe("computeMatchScrollY", () => {
  it("positions the match with headroom and never under-clamps against a stale smaller contentHeight", () => {
    expect(computeMatchScrollY({ y: 900, height: 20 }, 400, 2000)).toBe(828);
    // Clamps neatly when contentHeight is fresh and larger than target bottom.
    expect(computeMatchScrollY({ y: 950, height: 20 }, 400, 1000)).toBe(600);
    // Does not under-clamp if contentHeight is still stale from before expansion.
    expect(computeMatchScrollY({ y: 1300, height: 20 }, 400, 600)).toBe(920);
  });
});

describe("createFindScrollTracker", () => {
  it("defers scrolling when a card above expands until the active card reports fresh layout", () => {
    const tracker = createFindScrollTracker();
    tracker.recordViewportLayout(380, 400);
    tracker.recordContentSizeChange(380, 500);

    const rowA = buildRowLayoutSignature("a1", texts({ detail: "long detail" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });
    const rowB = buildRowLayoutSignature("a2", texts({ headline: "needle here" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });

    tracker.syncTarget(null, [rowA, rowB], false);
    tracker.recordCardLayout("a1", { y: 16, height: 120 });
    tracker.recordCardLayout("a2", { y: 146, height: 120 });
    tracker.recordGroupLayout("a2", "body", 40);
    tracker.recordFieldLayout("a2", "headline", "body", { y: 0, height: 20 });

    // Query expands a1's detail above a2 while active match is in a2.
    const rowAExpanded = buildRowLayoutSignature("a1", texts({ detail: "long detail" }), "ready", {
      title: false,
      subtitle: false,
      detail: true,
    });
    const sync = tracker.syncTarget(
      { match: match({ agentId: "a2", field: "headline", start: 0, end: 6 }), fieldText: "needle here", navTick: 1 },
      [rowAExpanded, rowB],
      false,
    );

    // Must NOT immediately scroll to stale Y=146+40!
    expect(sync).toEqual({ scrollY: null, awaitingLayout: true });

    // a1's own layout arrives first — still waiting on a2's shifted Y.
    expect(tracker.recordCardLayout("a1", { y: 16, height: 820 })).toBeNull();

    // Fresh layout for a2 arrives at y=846 before contentSizeChange -> brings [886, 906] into 400px viewport (506).
    expect(tracker.recordCardLayout("a2", { y: 846, height: 120 })).toBe(506);
    // Once ScrollView reports the grown content height (1300), re-resolves to comfortable headroom (886 - 72 = 814).
    expect(tracker.recordContentSizeChange(380, 1300)).toBe(814);
  });

  it("re-resolves when a card is inserted or removed above the active card with the same agentId", () => {
    const tracker = createFindScrollTracker();
    tracker.recordViewportLayout(380, 400);

    const rowA = buildRowLayoutSignature("a1", texts(), "ready", { title: false, subtitle: false, detail: false });
    const rowB = buildRowLayoutSignature("a2", texts({ headline: "needle" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });
    const target = {
      match: match({ agentId: "a2", field: "headline", start: 0, end: 6 }),
      fieldText: "needle",
      navTick: 1,
    };

    tracker.syncTarget(target, [rowA, rowB], false);
    tracker.recordCardLayout("a2", { y: 146, height: 120 });
    tracker.recordGroupLayout("a2", "body", 40);
    expect(tracker.recordFieldLayout("a2", "headline", "body", { y: 0, height: 20 })).toBe(114);

    // Card a0 inserted above a1/a2; active match agentId and navTick stay identical.
    const rowZero = buildRowLayoutSignature("a0", texts(), "ready", { title: false, subtitle: false, detail: false });
    const insertSync = tracker.syncTarget(target, [rowZero, rowA, rowB], false);
    expect(insertSync).toEqual({ scrollY: null, awaitingLayout: true });
    expect(tracker.recordCardLayout("a2", { y: 366, height: 120 })).toBe(334);

    // Both a0 and a1 removed above a2 -> a2 moves to index 0 (y=16).
    const removeSync = tracker.syncTarget(target, [rowB], false);
    expect(removeSync).toEqual({ scrollY: null, awaitingLayout: true });
    expect(tracker.recordCardLayout("a2", { y: 16, height: 120 })).toBe(0);
  });

  it("flushes a deferred scroll if an expansion/text update left geometry unchanged", () => {
    const tracker = createFindScrollTracker();
    tracker.recordViewportLayout(380, 400);

    const rowA = buildRowLayoutSignature("a1", texts({ title: "Short" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });
    tracker.syncTarget(null, [rowA], false);
    tracker.recordCardLayout("a1", { y: 300, height: 120 });
    tracker.recordGroupLayout("a1", "top", 12);
    tracker.recordFieldLayout("a1", "title", "top", { y: 0, height: 20 });

    // Title expands (no line wrap change for a short title, so onLayout never refires).
    const rowAExpanded = buildRowLayoutSignature("a1", texts({ title: "Short" }), "ready", {
      title: true,
      subtitle: false,
      detail: false,
    });
    const sync = tracker.syncTarget(
      { match: match({ agentId: "a1", field: "title", start: 0, end: 5 }), fieldText: "Short", navTick: 1 },
      [rowAExpanded],
      false,
    );
    expect(sync).toEqual({ scrollY: null, awaitingLayout: true });
    expect(tracker.flushPending()).toBe(240);
  });
});
