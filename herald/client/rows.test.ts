import { describe, expect, it } from "vitest";

import type { AttentionEntry } from "../shared/herald";
import { joinRows, rowKey, rowSubtitle, rowTitle, sortRows, withAlpha, workspaceKey, type FlaggedAgent } from "./rows";
import {
  AGENT_PARAM,
  focusedAgentId,
  focusedHostId,
  focusedServerId,
  HERALD_SCREEN_ID,
  heraldScreenInput,
  HOST_PARAM,
  isFocused,
} from "./screen";

const H = { serverId: "s1", label: "Mac" };

function entry(overrides: Partial<AttentionEntry> = {}): AttentionEntry {
  return {
    agentId: "a1",
    workspaceId: "w1",
    workspaceTitle: "Stored title",
    agentTitle: null,
    lastRequest: null,
    cwd: "/Users/me/projects/app",
    reason: "question",
    eventId: "e1",
    requestId: null,
    createdAt: "2026-10-07T10:00:00.000Z",
    headline: "Which branch?",
    detail: null,
    summary: { status: "pending" },
    ...overrides,
  };
}

function flagged(overrides: Partial<FlaggedAgent> = {}): FlaggedAgent {
  return {
    id: "a2",
    title: null,
    workspaceId: "w1",
    cwd: "/Users/me/projects/app",
    status: "idle",
    attentionReason: "finished",
    at: "2026-10-07T09:00:00.000Z",
    ...overrides,
  };
}

describe("joinRows", () => {
  it("lists Herald's entry over Paseo's flag for the same agent", () => {
    const rows = joinRows([entry()], [flagged({ id: "a1" })], H);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.reason).toBe("question");
    expect(rows[0]?.entry?.eventId).toBe("e1");
  });

  it("adds Paseo-flagged agents Herald has no entry for, newest first", () => {
    const rows = joinRows(
      [entry()],
      [flagged({ at: "2026-10-07T11:00:00.000Z", attentionReason: "permission" })],
      H,
    );
    expect(rows.map((row) => row.agentId)).toEqual(["a2", "a1"]);
    expect(rows[0]?.entry).toBeNull();
  });

  it("leaves out a finished turn Herald has no entry for, but keeps one that is still unanswered", () => {
    const rows = joinRows(
      [],
      [
        flagged({ id: "done", attentionReason: "finished" }),
        flagged({ id: "asking", attentionReason: "permission" }),
        flagged({ id: "failed", attentionReason: "error" }),
        flagged({ id: "plain", attentionReason: null }),
      ],
      H,
    );
    expect(rows.map((row) => row.agentId).sort()).toEqual(["asking", "failed", "plain"]);
  });

  it("still lists a finished turn Herald does have an entry for", () => {
    const rows = joinRows([entry({ agentId: "a3", reason: "finished" })], [flagged({ id: "a3" })], H);
    expect(rows.map((row) => row.agentId)).toEqual(["a3"]);
    expect(rows[0]?.entry?.reason).toBe("finished");
  });

  it("drops a closed session and a finished turn on a running agent", () => {
    const rows = joinRows(
      [],
      [
        flagged({ id: "closed", status: "closed", attentionReason: "permission" }),
        flagged({ id: "outran", status: "running", attentionReason: "finished" }),
        flagged({ id: "asking", status: "running", attentionReason: "permission" }),
      ],
      H,
    );
    expect(rows.map((row) => row.agentId)).toEqual(["asking"]);
  });

  it("calls a flag with no reason plain attention", () => {
    expect(joinRows([], [flagged({ attentionReason: null })], H)[0]?.reason).toBe("attention");
  });
});

describe("row names", () => {
  it("prefers Paseo's current workspace title, then the stored one, then the folder", () => {
    const [row] = joinRows([entry()], [], H);
    if (row === undefined) throw new Error("no row");
    expect(rowTitle(row, { [workspaceKey("s1", "w1")]: "Live title" })).toBe("Live title");
    expect(rowTitle(row, {})).toBe("Stored title");
    expect(rowTitle({ ...row, entry: null }, {})).toBe("app");
  });

  it("subtitles with the agent's title, else what it was last asked", () => {
    const [row] = joinRows([entry({ lastRequest: "Fix the build" })], [], H);
    if (row === undefined) throw new Error("no row");
    expect(rowSubtitle(row)).toBe("Fix the build");
    expect(rowSubtitle({ ...row, title: "  Release  " })).toBe("Release");
    expect(rowSubtitle({ ...row, entry: null })).toBeNull();
  });
});

describe("withAlpha", () => {
  it("tints a six-digit hex and falls back for anything else", () => {
    expect(withAlpha("#ffaa00", "26")).toBe("#ffaa0026");
    expect(withAlpha("rgb(1, 2, 3)", "26", "#000000")).toBe("#000000");
  });
});

describe("screen params", () => {
  it("round-trips the focused agent through the screen input", () => {
    const input = heraldScreenInput("a1");
    expect(input).toEqual({ screenId: HERALD_SCREEN_ID, params: { [AGENT_PARAM]: "a1" } });
    expect(focusedAgentId(input.params ?? {})).toBe("a1");
  });

  it("focuses nothing without the param, or with it empty", () => {
    expect(heraldScreenInput()).toEqual({ screenId: HERALD_SCREEN_ID, params: {} });
    expect(focusedAgentId({})).toBeNull();
    expect(focusedAgentId({ [AGENT_PARAM]: "" })).toBeNull();
  });
});

describe("rows across hosts", () => {
  const other = { serverId: "s2", label: "Build box" };

  it("carries the host id and label on every row", () => {
    const [mine] = joinRows([entry()], [], H);
    const [theirs] = joinRows([], [flagged({ attentionReason: "permission" })], other);
    expect(mine).toMatchObject({ serverId: "s1", hostLabel: "Mac", herald: "ok" });
    expect(theirs).toMatchObject({ serverId: "s2", hostLabel: "Build box", herald: "ok" });
    expect(joinRows([], [flagged({ attentionReason: "permission" })], { ...other, herald: "absent" })[0]?.herald).toBe("absent");
  });

  it("keys the same agent id on two hosts apart", () => {
    expect(rowKey("s1", "a1")).not.toBe(rowKey("s2", "a1"));
    expect(rowKey("s1", "a1")).toBe(rowKey("s1", "a1"));
    // A delimiter that cannot occur in an id, so no pair of ids can collide by concatenation.
    expect(rowKey("s1", "a1")).not.toBe(rowKey("s", "1a1"));
  });

  it("names a row's workspace by its own host, not another host's workspace of the same id", () => {
    const [mine] = joinRows([entry()], [], H);
    const [theirs] = joinRows([entry()], [], other);
    if (mine === undefined || theirs === undefined) throw new Error("no row");
    const names = { [workspaceKey("s1", "w1")]: "Mac work", [workspaceKey("s2", "w1")]: "Box work" };
    expect(rowTitle(mine, names)).toBe("Mac work");
    expect(rowTitle(theirs, names)).toBe("Box work");
    expect(rowTitle(theirs, { [workspaceKey("s1", "w1")]: "Mac work" })).toBe("Stored title");
  });

  it("sorts newest first across hosts, and stably for equal times", () => {
    const rows = sortRows([
      ...joinRows([entry({ createdAt: "2026-10-07T09:00:00.000Z" })], [], H),
      ...joinRows([entry({ createdAt: "2026-10-07T11:00:00.000Z" })], [], other),
      ...joinRows([entry({ agentId: "a0", createdAt: "2026-10-07T09:00:00.000Z" })], [], other),
    ]);
    // 09:00 ties break on the row key, so the order does not depend on which host answered first.
    expect(rows.map((row) => `${row.serverId}/${row.agentId}`)).toEqual(["s2/a1", "s1/a1", "s2/a0"]);
  });
});

describe("screen params across hosts", () => {
  it("round-trips the focused (host, agent) through the screen input", () => {
    const input = heraldScreenInput("a1", "s2");
    expect(input).toEqual({ screenId: HERALD_SCREEN_ID, params: { [AGENT_PARAM]: "a1", [HOST_PARAM]: "s2" } });
    expect(focusedAgentId(input.params ?? {})).toBe("a1");
    expect(focusedServerId(input.params ?? {})).toBe("s2");
  });

  it("focuses only the row on the named host when two hosts share an agent id", () => {
    const params = heraldScreenInput("a1", "s2").params ?? {};
    expect(isFocused(params, { serverId: "s2", agentId: "a1" }, "s1")).toBe(true);
    expect(isFocused(params, { serverId: "s1", agentId: "a1" }, "s1")).toBe(false);
    expect(isFocused(params, { serverId: "s2", agentId: "a9" }, "s1")).toBe(false);
  });

  it("focuses a link saved before the panel spanned hosts on the host whose route it was opened on", () => {
    const params = heraldScreenInput("a1").params ?? {};
    expect(params).toEqual({ [AGENT_PARAM]: "a1" });
    expect(focusedServerId(params)).toBeNull();
    // Opened on host s1's route: s1's agent, never another host's agent with the same id.
    expect(isFocused(params, { serverId: "s1", agentId: "a1" }, "s1")).toBe(true);
    expect(isFocused(params, { serverId: "s2", agentId: "a1" }, "s1")).toBe(false);
    expect(isFocused(params, { serverId: "s2", agentId: "a1" }, "s2")).toBe(true);
    expect(focusedHostId(params, "s1")).toBe("s1");
    expect(focusedHostId(heraldScreenInput("a1", "s2").params ?? {}, "s1")).toBe("s2");
    expect(focusedHostId({}, "s1")).toBeNull();
    expect(isFocused({}, { serverId: "s1", agentId: "a1" }, "s1")).toBe(false);
  });

  it("writes no host without an agent", () => {
    expect(heraldScreenInput(null, "s2")).toEqual({ screenId: HERALD_SCREEN_ID, params: {} });
  });
});
