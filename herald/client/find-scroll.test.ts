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
import { rowKey } from "./rows";

const HOST_A = "srv-a";
const HOST_B = "srv-b";

function texts(overrides: Partial<CardTexts> = {}): CardTexts {
  return {
    reason: "Question",
    title: "Workspace",
    host: null,
    subtitle: "Agent subtitle",
    headline: "Headline text",
    detail: "Detail text",
    summary: "Summary sentence.",
    summaryError: null,
    ...overrides,
  };
}

function match(overrides: Partial<FindMatch> = {}): FindMatch {
  const serverId = overrides.serverId ?? HOST_A;
  const agentId = overrides.agentId ?? "a1";
  return {
    index: 0,
    rowKey: overrides.rowKey ?? rowKey(serverId, agentId),
    serverId,
    agentId,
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

    const k1 = rowKey(HOST_A, "a1");
    const k2 = rowKey(HOST_A, "a2");
    const rowA = buildRowLayoutSignature(k1, texts({ detail: "long detail" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });
    const rowB = buildRowLayoutSignature(k2, texts({ headline: "needle here" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });

    tracker.syncTarget(null, [rowA, rowB], false);
    tracker.recordCardLayout(k1, { y: 16, height: 120 });
    tracker.recordCardLayout(k2, { y: 146, height: 120 });
    tracker.recordGroupLayout(k2, "body", 40);
    tracker.recordFieldLayout(k2, "headline", "body", { y: 0, height: 20 });

    // Query expands a1's detail above a2 while active match is in a2.
    const rowAExpanded = buildRowLayoutSignature(k1, texts({ detail: "long detail" }), "ready", {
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
    expect(tracker.recordCardLayout(k1, { y: 16, height: 820 })).toBeNull();

    // Fresh layout for a2 arrives at y=846 before contentSizeChange -> brings [886, 906] into 400px viewport (506).
    expect(tracker.recordCardLayout(k2, { y: 846, height: 120 })).toBe(506);
    // Once ScrollView reports the grown content height (1300), re-resolves to comfortable headroom (886 - 72 = 814).
    expect(tracker.recordContentSizeChange(380, 1300)).toBe(814);
  });

  it("re-resolves when a card is inserted or removed above the active card with the same rowKey", () => {
    const tracker = createFindScrollTracker();
    tracker.recordViewportLayout(380, 400);

    const k0 = rowKey(HOST_A, "a0");
    const k1 = rowKey(HOST_A, "a1");
    const k2 = rowKey(HOST_A, "a2");
    const rowA = buildRowLayoutSignature(k1, texts(), "ready", { title: false, subtitle: false, detail: false });
    const rowB = buildRowLayoutSignature(k2, texts({ headline: "needle" }), "ready", {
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
    tracker.recordCardLayout(k2, { y: 146, height: 120 });
    tracker.recordGroupLayout(k2, "body", 40);
    expect(tracker.recordFieldLayout(k2, "headline", "body", { y: 0, height: 20 })).toBe(114);

    // Card a0 inserted above a1/a2; active match rowKey and navTick stay identical.
    const rowZero = buildRowLayoutSignature(k0, texts(), "ready", { title: false, subtitle: false, detail: false });
    const insertSync = tracker.syncTarget(target, [rowZero, rowA, rowB], false);
    expect(insertSync).toEqual({ scrollY: null, awaitingLayout: true });
    expect(tracker.recordCardLayout(k2, { y: 366, height: 120 })).toBe(334);

    // Both a0 and a1 removed above a2 -> a2 moves to index 0 (y=16).
    const removeSync = tracker.syncTarget(target, [rowB], false);
    expect(removeSync).toEqual({ scrollY: null, awaitingLayout: true });
    expect(tracker.recordCardLayout(k2, { y: 16, height: 120 })).toBe(0);
  });

  it("keeps line measurements for unchanged fields when the summary arrives later", () => {
    const tracker = createFindScrollTracker();
    tracker.recordViewportLayout(380, 300);
    tracker.recordContentSizeChange(380, 1200);

    const k1 = rowKey(HOST_A, "a1");
    // A long command with short early lines and a long trailing section so linear character estimation
    // would underestimate the match's Y by ~70+ px compared to actual wrapped line boxes.
    const longDetail =
      "cmd\n--a\n--b\n--c\n--d\n--e\n--f\n--g\n--h\n--i\n--j\n--k\n--l\n--m\n--n\n--o\n--p\n--q\n--r\n" +
      "needle_here " +
      "z".repeat(400);
    const needleStart = longDetail.indexOf("needle_here");
    const lines: TextLineLayout[] = [
      { text: "cmd", y: 0, height: 18 },
      { text: "--a", y: 18, height: 18 },
      { text: "--b", y: 36, height: 18 },
      { text: "--c", y: 54, height: 18 },
      { text: "--d", y: 72, height: 18 },
      { text: "--e", y: 90, height: 18 },
      { text: "--f", y: 108, height: 18 },
      { text: "--g", y: 126, height: 18 },
      { text: "--h", y: 144, height: 18 },
      { text: "--i", y: 162, height: 18 },
      { text: "--j", y: 180, height: 18 },
      { text: "--k", y: 198, height: 18 },
      { text: "--l", y: 216, height: 18 },
      { text: "--m", y: 234, height: 18 },
      { text: "--n", y: 252, height: 18 },
      { text: "--o", y: 270, height: 18 },
      { text: "--p", y: 288, height: 18 },
      { text: "--q", y: 306, height: 18 },
      { text: "--r", y: 324, height: 18 },
      { text: "needle_here " + "z".repeat(400), y: 342, height: 18 },
    ];

    const pendingRow = buildRowLayoutSignature(
      k1,
      texts({ detail: longDetail, summary: "Writing the summary…" }),
      "pending",
      { title: false, subtitle: false, detail: true },
    );
    const firstMatch = match({ index: 0, agentId: "a1", field: "detail", start: needleStart, end: needleStart + 11 });

    tracker.syncTarget({ match: firstMatch, fieldText: longDetail, navTick: 1 }, [pendingRow], false);
    tracker.recordCardLayout(k1, { y: 16, height: 500 });
    tracker.recordGroupLayout(k1, "body", 40);
    tracker.recordFieldLayout(k1, "detail", "body", { y: 20, height: 360 });
    const exactScrollY = tracker.recordFieldTextLayout(k1, "detail", lines);
    // Exact Y of needle_here is 16 + 40 + 20 + 342 = 418; with 300px viewport headroom = floor((300-18)*0.25) = 70 -> 348.
    expect(exactScrollY).toBe(348);

    // Summary arrives! React Native does NOT re-fire onTextLayout for the unchanged detail field.
    const readyRow = buildRowLayoutSignature(
      k1,
      texts({ detail: longDetail, summary: "The command is ready to run." }),
      "ready",
      { title: false, subtitle: false, detail: true },
    );
    const afterSummary = tracker.syncTarget(
      { match: firstMatch, fieldText: longDetail, navTick: 1 },
      [readyRow],
      false,
    );
    expect(afterSummary.awaitingLayout).toBe(false);

    // Stepping Next again (navTick: 2) still uses the preserved line boxes instead of falling back to estimation.
    const afterNext = tracker.syncTarget(
      { match: firstMatch, fieldText: longDetail, navTick: 2 },
      [readyRow],
      false,
    );
    expect(afterNext).toEqual({ scrollY: 348, awaitingLayout: false });
  });

  it("respects user scroll when a new matching card arrives above until the user steps again", () => {
    const tracker = createFindScrollTracker();
    tracker.recordViewportLayout(380, 400);
    tracker.recordContentSizeChange(380, 1200);

    const kNew = rowKey(HOST_A, "a0");
    const kOld = rowKey(HOST_A, "a1");
    const oldRow = buildRowLayoutSignature(kOld, texts({ headline: "needle here" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });
    const newRow = buildRowLayoutSignature(kNew, texts({ headline: "needle newer" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });

    const initialMatch = match({ index: 0, agentId: "a1", field: "headline", start: 0, end: 6 });
    tracker.syncTarget({ match: initialMatch, fieldText: "needle here", navTick: 1 }, [oldRow], false);
    tracker.recordCardLayout(kOld, { y: 16, height: 120 });
    tracker.recordGroupLayout(kOld, "body", 40);
    expect(tracker.recordFieldLayout(kOld, "headline", "body", { y: 0, height: 20 })).toBe(0);

    // User manually scrolls away (drag or mouse wheel).
    tracker.markUserScrolled();

    // Refresh prepends a new matching card above a1 -> a1's global match index shifts from 0 to 1,
    // but navTick did not change. Must NOT pull the user back.
    const shiftedMatch = match({ index: 1, agentId: "a1", field: "headline", start: 0, end: 6 });
    const afterRefresh = tracker.syncTarget(
      { match: shiftedMatch, fieldText: "needle here", navTick: 1 },
      [newRow, oldRow],
      false,
    );
    expect(afterRefresh).toEqual({ scrollY: null, awaitingLayout: false });
    expect(tracker.recordCardLayout(kOld, { y: 300, height: 120 })).toBeNull();

    // Once the user explicitly steps again (navTick: 2), scrolling resumes.
    const afterStep = tracker.syncTarget(
      { match: shiftedMatch, fieldText: "needle here", navTick: 2 },
      [newRow, oldRow],
      false,
    );
    expect(afterStep.scrollY).toBe(268);
  });

  it("keeps manual scrolling across a gap with no matches until the next find action", () => {
    const k1 = rowKey(HOST_A, "a1");
    const row = buildRowLayoutSignature(k1, texts({ headline: "needle here" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });
    const target = (navTick: number) => ({
      match: match({ field: "headline", start: 0, end: 6 }),
      fieldText: "needle here",
      navTick,
    });
    const setup = () => {
      const tracker = createFindScrollTracker();
      tracker.recordViewportLayout(380, 400);
      tracker.recordContentSizeChange(380, 1200);
      tracker.syncTarget(null, [row], false);
      tracker.recordCardLayout(k1, { y: 300, height: 120 });
      tracker.recordGroupLayout(k1, "body", 40);
      tracker.recordFieldLayout(k1, "headline", "body", { y: 0, height: 20 });
      return tracker;
    };
    const still = { scrollY: null, awaitingLayout: false };

    // Scrolled away before the gap.
    const before = setup();
    expect(before.syncTarget(target(1), [row], false).scrollY).toBe(268);
    before.markUserScrolled();
    before.syncTarget({ match: null, navTick: 1 }, [row], false);
    expect(before.syncTarget(target(1), [row], false)).toEqual(still);
    expect(before.syncTarget(target(2), [row], false).scrollY).toBe(268);

    // Scrolled away during the gap, for a query that matched nothing at first.
    const during = setup();
    during.syncTarget({ match: null, navTick: 1 }, [row], false);
    during.markUserScrolled();
    expect(during.syncTarget(target(1), [row], false)).toEqual(still);

    // A new query with no match yet forgets the scrolling done under the old one.
    const requeried = setup();
    requeried.syncTarget(target(1), [row], false);
    requeried.markUserScrolled();
    requeried.syncTarget({ match: null, navTick: 2 }, [row], false);
    expect(requeried.syncTarget(target(2), [row], false).scrollY).toBe(268);

    // Closing find forgets it too.
    const closed = setup();
    closed.syncTarget(target(1), [row], false);
    closed.markUserScrolled();
    closed.syncTarget(null, [row], false);
    expect(closed.syncTarget(target(1), [row], false).scrollY).toBe(268);
  });

  it("scrolls to a match that arrives after a gap when the user has not scrolled", () => {
    const tracker = createFindScrollTracker();
    tracker.recordViewportLayout(380, 400);
    tracker.recordContentSizeChange(380, 1200);
    const k1 = rowKey(HOST_A, "a1");
    const row = buildRowLayoutSignature(k1, texts({ headline: "needle here" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });
    const target = { match: match({ field: "headline", start: 0, end: 6 }), fieldText: "needle here", navTick: 1 };

    tracker.syncTarget({ match: null, navTick: 1 }, [], false);
    expect(tracker.syncTarget(target, [row], false)).toEqual({ scrollY: null, awaitingLayout: true });
    tracker.recordCardLayout(k1, { y: 300, height: 120 });
    tracker.recordGroupLayout(k1, "body", 40);
    expect(tracker.recordFieldLayout(k1, "headline", "body", { y: 0, height: 20 })).toBe(268);
  });

  it("tracks two hosts with the same agentId independently by rowKey", () => {
    const tracker = createFindScrollTracker();
    tracker.recordViewportLayout(380, 400);
    tracker.recordContentSizeChange(380, 1200);

    const kA = rowKey(HOST_A, "shared");
    const kB = rowKey(HOST_B, "shared");
    const rowA = buildRowLayoutSignature(kA, texts({ headline: "needle" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });
    const rowB = buildRowLayoutSignature(kB, texts({ headline: "needle" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });

    tracker.syncTarget(null, [rowA, rowB], false);
    tracker.recordCardLayout(kA, { y: 16, height: 120 });
    tracker.recordGroupLayout(kA, "body", 40);
    tracker.recordFieldLayout(kA, "headline", "body", { y: 0, height: 20 });

    tracker.recordCardLayout(kB, { y: 420, height: 120 });
    tracker.recordGroupLayout(kB, "body", 40);
    tracker.recordFieldLayout(kB, "headline", "body", { y: 0, height: 20 });

    expect(tracker.getCardY(kA)).toBe(16);
    expect(tracker.getCardY(kB)).toBe(420);

    const toB = tracker.syncTarget(
      {
        match: match({ index: 1, serverId: HOST_B, agentId: "shared", field: "headline", start: 0, end: 6 }),
        fieldText: "needle",
        navTick: 1,
      },
      [rowA, rowB],
      false,
    );
    expect(toB.scrollY).toBe(388);
  });

  it("flushes a deferred scroll if an expansion/text update left geometry unchanged", () => {
    const tracker = createFindScrollTracker();
    tracker.recordViewportLayout(380, 400);

    const k1 = rowKey(HOST_A, "a1");
    const rowA = buildRowLayoutSignature(k1, texts({ title: "Short" }), "ready", {
      title: false,
      subtitle: false,
      detail: false,
    });
    tracker.syncTarget(null, [rowA], false);
    tracker.recordCardLayout(k1, { y: 300, height: 120 });
    tracker.recordGroupLayout(k1, "top", 12);
    tracker.recordFieldLayout(k1, "title", "top", { y: 0, height: 20 });

    // Title expands (no line wrap change for a short title, so onLayout never refires).
    const rowAExpanded = buildRowLayoutSignature(k1, texts({ title: "Short" }), "ready", {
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
