import { describe, expect, it } from "vitest";

import type { AttentionEntry } from "../shared/herald";
import {
  buildFindIndex,
  cardTexts,
  clampMatchIndex,
  classifyFindShortcut,
  findFieldKey,
  formatMatchStatus,
  matchRefOf,
  noSummaryText,
  preserveMatchIndex,
  segmentText,
  stepMatchIndex,
  type FindKeyEvent,
} from "./find";
import { joinRows, rowKey, workspaceKey, type FlaggedAgent, type Row, type RowHost } from "./rows";

const LOCAL_HOST: RowHost = { serverId: "srv-local", label: "MacBook Pro" };
const REMOTE_HOST: RowHost = { serverId: "srv-remote", label: "Linux Box" };

function entry(overrides: Partial<AttentionEntry> = {}): AttentionEntry {
  return {
    agentId: "a1",
    workspaceId: "w1",
    workspaceTitle: "Stored workspace",
    agentTitle: "Build fix",
    lastRequest: "Fix the build",
    cwd: "/Users/me/projects/paseo",
    reason: "question",
    eventId: "e1",
    requestId: null,
    createdAt: "2026-12-08T10:00:00.000Z",
    headline: "Which branch should I push?",
    detail: "Ready to push to origin/main or feat/build.",
    summary: { status: "ready", text: "Asks which branch to push the build fix to.", model: "haiku" },
    ...overrides,
  };
}

function flagged(overrides: Partial<FlaggedAgent> = {}): FlaggedAgent {
  return {
    id: "a2",
    title: null,
    workspaceId: "w2",
    cwd: "/Users/me/projects/herald",
    status: "running",
    attentionReason: "permission",
    at: "2026-12-08T09:00:00.000Z",
    ...overrides,
  };
}

function key(overrides: Partial<FindKeyEvent> = {}): FindKeyEvent {
  return {
    key: "",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

describe("cardTexts", () => {
  it("extracts all visible fields for a ready Herald entry", () => {
    const [row] = joinRows([entry()], [], LOCAL_HOST);
    if (row === undefined) throw new Error("missing row");
    expect(cardTexts(row, { [workspaceKey(LOCAL_HOST.serverId, "w1")]: "Live workspace" }, false)).toEqual({
      reason: "Question",
      title: "Live workspace",
      host: null,
      subtitle: "Build fix",
      headline: "Which branch should I push?",
      detail: "Ready to push to origin/main or feat/build.",
      summary: "Asks which branch to push the build fix to.",
      summaryError: null,
    });
    expect(cardTexts(row, { [workspaceKey(LOCAL_HOST.serverId, "w1")]: "Live workspace" }, true).host).toBe(
      "MacBook Pro",
    );
  });

  it("extracts fallback fields for a failed summary and entry-less flags across Herald states", () => {
    const [failedRow] = joinRows(
      [
        entry({
          agentId: "a-fail",
          summary: { status: "failed", fallback: "Fallback sentence.", error: "Timed out" },
        }),
      ],
      [],
      LOCAL_HOST,
    );
    const [okFlagRow] = joinRows([], [flagged({ id: "a-flag", attentionReason: null })], LOCAL_HOST);
    const [loadingFlagRow] = joinRows(
      [],
      [flagged({ id: "a-load", attentionReason: "permission" })],
      { ...REMOTE_HOST, herald: "loading" },
    );
    const [unavailFlagRow] = joinRows(
      [],
      [flagged({ id: "a-unavail", attentionReason: "error" })],
      { ...REMOTE_HOST, herald: "unavailable" },
    );
    const [absentFlagRow] = joinRows(
      [],
      [flagged({ id: "a-absent", attentionReason: "finished" })],
      { ...REMOTE_HOST, herald: "absent" },
    );
    if (
      failedRow === undefined ||
      okFlagRow === undefined ||
      loadingFlagRow === undefined ||
      unavailFlagRow === undefined ||
      absentFlagRow === undefined
    ) {
      throw new Error("missing row");
    }

    expect(cardTexts(failedRow, {}).summary).toBe("Fallback sentence.");
    expect(cardTexts(failedRow, {}).summaryError).toBe("Summary failed: Timed out");

    expect(cardTexts(okFlagRow, {})).toEqual({
      reason: "Needs you",
      title: "herald",
      host: null,
      subtitle: null,
      headline: "Waiting for you.",
      detail: "No summary: this happened before Herald was watching this agent.",
      summary: null,
      summaryError: null,
    });
    expect(cardTexts(loadingFlagRow, {}).detail).toBe("Loading the summary…");
    expect(cardTexts(unavailFlagRow, {}).detail).toBe("No summary: Herald on Linux Box did not answer.");
    expect(cardTexts(absentFlagRow, {}).detail).toBe(
      "No summary: Herald is not running on Linux Box, or is an older version without cross-host summaries.",
    );
    expect(noSummaryText(absentFlagRow)).toBe(cardTexts(absentFlagRow, {}).detail);
  });

  it("extracts pending and off summary messages", () => {
    const [pendingRow] = joinRows([entry({ summary: { status: "pending" } })], [], LOCAL_HOST);
    const [offRow] = joinRows([entry({ summary: { status: "off", fallback: "Fallback" } })], [], LOCAL_HOST);
    if (pendingRow === undefined || offRow === undefined) throw new Error("missing row");

    expect(cardTexts(pendingRow, {}).summary).toBe("Writing the summary…");
    expect(cardTexts(offRow, {}).summary).toBe(
      "Not announced: this kind of event is switched off in settings.",
    );
  });
});

describe("buildFindIndex", () => {
  const rows: Row[] = joinRows(
    [
      entry({ agentId: "a1", createdAt: "2026-12-08T10:00:00.000Z" }),
      entry({
        agentId: "a2",
        workspaceId: "w2",
        workspaceTitle: "API server",
        agentTitle: null,
        lastRequest: "Check build regex (v1.2)",
        reason: "error",
        createdAt: "2026-12-08T09:00:00.000Z",
        headline: "Build failed with (v1.2)+ error",
        detail: null,
        summary: { status: "ready", text: "The build stopped on a test failure.", model: "haiku" },
      }),
    ],
    [],
    LOCAL_HOST,
  );

  it("returns no matches for an empty or whitespace-only query", () => {
    expect(buildFindIndex(rows, {}, "").matches).toEqual([]);
    expect(buildFindIndex(rows, {}, "   \t ").matches).toEqual([]);
  });

  it("finds case-insensitive matches across cards in visual field order", () => {
    const index = buildFindIndex(rows, { [workspaceKey(LOCAL_HOST.serverId, "w1")]: "Paseo app" }, "build");
    expect(index.matches.map((m) => `${m.agentId}:${m.field}@${m.start}-${m.end}`)).toEqual([
      "a1:subtitle@0-5",
      "a1:detail@37-42",
      "a1:summary@30-35",
      "a2:subtitle@6-11",
      "a2:headline@0-5",
      "a2:summary@4-9",
    ]);
    expect(index.matches.map((m) => m.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(index.byField.get(findFieldKey(rowKey(LOCAL_HOST.serverId, "a1"), "detail"))).toHaveLength(1);
  });

  it("treats regex metacharacters in the query as literal text", () => {
    const index = buildFindIndex(rows, {}, "(v1.2)");
    expect(index.matches.map((m) => `${m.agentId}:${m.field}`)).toEqual([
      "a2:subtitle",
      "a2:headline",
    ]);
  });

  it("preserves meaningful spaces in non-blank queries", () => {
    const index = buildFindIndex(rows, {}, "build ");
    expect(index.matches.map((m) => `${m.agentId}:${m.field}`)).toEqual([
      "a1:subtitle",
      "a1:summary",
      "a2:subtitle",
      "a2:headline",
      "a2:summary",
    ]);
  });

  it("finds multiple non-overlapping occurrences inside one field", () => {
    const [row] = joinRows([entry({ headline: "ha ha ha" })], [], LOCAL_HOST);
    if (row === undefined) throw new Error("missing row");
    const index = buildFindIndex([row], {}, "ha");
    const fieldMatches = index.byField.get(findFieldKey(rowKey(LOCAL_HOST.serverId, "a1"), "headline"));
    expect(fieldMatches?.map((m) => [m.index, m.start, m.end])).toEqual([
      [0, 0, 2],
      [1, 3, 5],
      [2, 6, 8],
    ]);
  });

  it("distinguishes two hosts with the same agentId and searches host labels and summary messages as shown", () => {
    const [localRow] = joinRows(
      [entry({ agentId: "shared-agent", workspaceId: "ws", headline: "Local needle", detail: null })],
      [],
      LOCAL_HOST,
    );
    const [remoteRow] = joinRows(
      [],
      [flagged({ id: "shared-agent", workspaceId: "ws", attentionReason: "error" })],
      { ...REMOTE_HOST, herald: "unavailable" },
    );
    if (localRow === undefined || remoteRow === undefined) throw new Error("missing row");

    const wsNames = {
      [workspaceKey(LOCAL_HOST.serverId, "ws")]: "Alpha on Mac",
      [workspaceKey(REMOTE_HOST.serverId, "ws")]: "Alpha on Linux",
    };

    // Same agentId on both hosts -> separate byField entries keyed by rowKey(serverId, agentId).
    const titleIndex = buildFindIndex([localRow, remoteRow], wsNames, "Alpha", { showHosts: true });
    expect(titleIndex.matches).toHaveLength(2);
    expect(titleIndex.matches[0]?.rowKey).toBe(rowKey(LOCAL_HOST.serverId, "shared-agent"));
    expect(titleIndex.matches[1]?.rowKey).toBe(rowKey(REMOTE_HOST.serverId, "shared-agent"));
    expect(titleIndex.byField.get(findFieldKey(rowKey(LOCAL_HOST.serverId, "shared-agent"), "title"))).toHaveLength(1);
    expect(titleIndex.byField.get(findFieldKey(rowKey(REMOTE_HOST.serverId, "shared-agent"), "title"))).toHaveLength(1);

    // Host labels are searched only when showHosts is true.
    expect(buildFindIndex([localRow, remoteRow], wsNames, "MacBook", { showHosts: false }).matches).toEqual([]);
    const hostIndex = buildFindIndex([localRow, remoteRow], wsNames, "MacBook", { showHosts: true });
    expect(hostIndex.matches.map((m) => `${m.serverId}:${m.field}`)).toEqual(["srv-local:host"]);

    // Flag-only summary messages are searched as shown.
    const unavailIndex = buildFindIndex([localRow, remoteRow], wsNames, "did not answer", { showHosts: true });
    expect(unavailIndex.matches.map((m) => `${m.serverId}:${m.field}`)).toEqual(["srv-remote:detail"]);
  });
});

describe("segmentText", () => {
  it("returns one plain segment when there are no matches", () => {
    expect(segmentText("Hello world", undefined)).toEqual([{ text: "Hello world", matchIndex: null }]);
    expect(segmentText("Hello world", [])).toEqual([{ text: "Hello world", matchIndex: null }]);
  });

  it("splits text into alternating plain and matched runs", () => {
    const k = rowKey(LOCAL_HOST.serverId, "a1");
    const segments = segmentText("Build the build now", [
      { index: 4, rowKey: k, serverId: LOCAL_HOST.serverId, agentId: "a1", field: "headline", start: 0, end: 5 },
      { index: 5, rowKey: k, serverId: LOCAL_HOST.serverId, agentId: "a1", field: "headline", start: 10, end: 15 },
    ]);
    expect(segments).toEqual([
      { text: "Build", matchIndex: 4 },
      { text: " the ", matchIndex: null },
      { text: "build", matchIndex: 5 },
      { text: " now", matchIndex: null },
    ]);
  });
});

describe("navigation and status helpers", () => {
  it("clamps and wraps match indices across boundaries", () => {
    expect(clampMatchIndex(5, 3)).toBe(2);
    expect(clampMatchIndex(-1, 3)).toBe(0);
    expect(clampMatchIndex(2, 0)).toBe(0);

    expect(stepMatchIndex(0, 3, 1)).toBe(1);
    expect(stepMatchIndex(2, 3, 1)).toBe(0);
    expect(stepMatchIndex(0, 3, -1)).toBe(2);
    expect(stepMatchIndex(0, 0, 1)).toBe(0);
  });

  it("preserves the selected match across refreshes that prepend new matching cards", () => {
    const [existing] = joinRows([entry({ agentId: "a1", headline: "needle here" })], [], LOCAL_HOST);
    const [newer] = joinRows(
      [entry({ agentId: "a0", createdAt: "2026-12-08T11:00:00.000Z", headline: "needle newer" })],
      [],
      LOCAL_HOST,
    );
    if (existing === undefined || newer === undefined) throw new Error("missing row");

    const before = buildFindIndex([existing], {}, "needle");
    const selected = matchRefOf(before.matches[0]!);
    const after = buildFindIndex([newer, existing], {}, "needle");

    expect(preserveMatchIndex(after.matches, selected, 0)).toBe(1);
    expect(after.matches[1]?.agentId).toBe("a1");

    // Falls back to clamped index when the selected match disappears.
    const gone = buildFindIndex([newer], {}, "needle");
    expect(preserveMatchIndex(gone.matches, selected, 1)).toBe(0);
  });

  it("formats match status labels", () => {
    expect(formatMatchStatus("", 0, 0)).toBe("");
    expect(formatMatchStatus("   ", 0, 0)).toBe("");
    expect(formatMatchStatus("foo", 0, 0)).toBe("No matches");
    expect(formatMatchStatus("foo", 0, 5)).toBe("1 of 5");
    expect(formatMatchStatus("foo", 4, 5)).toBe("5 of 5");
    expect(formatMatchStatus("foo", 9, 5)).toBe("5 of 5");
  });
});

describe("classifyFindShortcut", () => {
  it("opens find on Cmd+F on macOS and Ctrl+F elsewhere", () => {
    expect(classifyFindShortcut(key({ key: "f", metaKey: true }), true, false)).toBe("open");
    expect(classifyFindShortcut(key({ key: "F", metaKey: true }), true, true)).toBe("open");
    expect(classifyFindShortcut(key({ key: "f", ctrlKey: true }), true, false)).toBeNull();
    expect(classifyFindShortcut(key({ key: "f", ctrlKey: true }), false, false)).toBe("open");
    expect(classifyFindShortcut(key({ key: "f", metaKey: true }), false, false)).toBeNull();
    expect(classifyFindShortcut(key({ key: "f", metaKey: true, shiftKey: true }), true, false)).toBeNull();
  });

  it("handles Escape, Cmd/Ctrl+G, and F3 only while find is open", () => {
    expect(classifyFindShortcut(key({ key: "Escape" }), true, false)).toBeNull();
    expect(classifyFindShortcut(key({ key: "Escape" }), true, true)).toBe("close");

    expect(classifyFindShortcut(key({ key: "g", metaKey: true }), true, false)).toBeNull();
    expect(classifyFindShortcut(key({ key: "g", metaKey: true }), true, true)).toBe("next");
    expect(classifyFindShortcut(key({ key: "g", metaKey: true, shiftKey: true }), true, true)).toBe("previous");

    expect(classifyFindShortcut(key({ key: "g", ctrlKey: true }), false, true)).toBe("next");
    expect(classifyFindShortcut(key({ key: "F3" }), true, true)).toBe("next");
    expect(classifyFindShortcut(key({ key: "F3", shiftKey: true }), true, true)).toBe("previous");
  });

  it("ignores defaultPrevented and IME-composing events", () => {
    expect(classifyFindShortcut(key({ key: "f", metaKey: true, defaultPrevented: true }), true, false)).toBeNull();
    expect(classifyFindShortcut(key({ key: "f", metaKey: true, isComposing: true }), true, false)).toBeNull();
    expect(classifyFindShortcut(key({ key: "f", metaKey: true, keyCode: 229 }), true, false)).toBeNull();
  });
});
