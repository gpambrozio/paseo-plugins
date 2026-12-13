import { describe, expect, it } from "vitest";

import type { AttentionEntry } from "../shared/herald";
import { loadWaiting, remoteHostKeys, splitHostKey, type HostSource } from "./aggregate";
import { workspaceKey, type FlaggedAgent } from "./rows";

function entry(overrides: Partial<AttentionEntry> = {}): AttentionEntry {
  return {
    agentId: "a1",
    workspaceId: "w1",
    workspaceTitle: "Stored",
    agentTitle: null,
    lastRequest: null,
    cwd: "/work/app",
    reason: "question",
    eventId: "e1",
    requestId: null,
    createdAt: "2026-10-07T10:00:00.000Z",
    headline: "Which branch?",
    detail: null,
    summary: { status: "ready", text: "Pick a branch.", model: "haiku" },
    ...overrides,
  };
}

function flagged(overrides: Partial<FlaggedAgent> = {}): FlaggedAgent {
  return {
    id: "a2",
    title: null,
    workspaceId: "w1",
    cwd: "/work/app",
    status: "idle",
    attentionReason: "permission",
    at: "2026-10-07T09:00:00.000Z",
    ...overrides,
  };
}

function source(serverId: string, overrides: Partial<HostSource> = {}): HostSource {
  return {
    serverId,
    label: `Host ${serverId}`,
    listFlagged: async function listFlagged() {
      return [];
    },
    listWorkspaces: async function listWorkspaces() {
      return [];
    },
    listAttention: async function listAttention() {
      return [];
    },
    ...overrides,
  };
}

describe("loadWaiting", () => {
  it("joins and sorts rows of every host, newest first, each tagged with its host", async () => {
    const waiting = await loadWaiting([
      source("s1", {
        listAttention: async () => [entry({ createdAt: "2026-10-07T10:00:00.000Z" })],
      }),
      source("s2", {
        listAttention: async () => [entry({ eventId: "e2", createdAt: "2026-10-07T12:00:00.000Z" })],
        listFlagged: async () => [flagged({ id: "a3", at: "2026-10-07T11:00:00.000Z" })],
      }),
    ]);
    expect(waiting.rows.map((row) => [row.serverId, row.agentId, row.hostLabel])).toEqual([
      ["s2", "a1", "Host s2"],
      ["s2", "a3", "Host s2"],
      ["s1", "a1", "Host s1"],
    ]);
    expect(waiting.hostCount).toBe(2);
    expect(waiting.failures).toEqual([]);
  });

  it("keeps the same agent id on two hosts as two rows", async () => {
    const waiting = await loadWaiting([
      source("s1", { listAttention: async () => [entry()] }),
      source("s2", { listAttention: async () => [entry()] }),
    ]);
    expect(waiting.rows).toHaveLength(2);
    expect(new Set(waiting.rows.map((row) => row.serverId))).toEqual(new Set(["s1", "s2"]));
  });

  it("keeps workspace titles of the same id apart by host", async () => {
    const waiting = await loadWaiting([
      source("s1", { listWorkspaces: async () => [{ id: "w1", title: "Mac work" }] }),
      source("s2", { listWorkspaces: async () => [{ id: "w1", title: "Box work" }] }),
    ]);
    expect(waiting.workspaceNames).toEqual({
      [workspaceKey("s1", "w1")]: "Mac work",
      [workspaceKey("s2", "w1")]: "Box work",
    });
  });

  it("lists the hosts that answered when one fails, and reports the one that did not", async () => {
    const waiting = await loadWaiting([
      source("s1", { listAttention: async () => [entry()] }),
      source("s2", {
        listFlagged: async () => {
          throw new Error("Paseo host is disconnected: s2");
        },
      }),
    ]);
    expect(waiting.rows.map((row) => row.serverId)).toEqual(["s1"]);
    expect(waiting.failures).toEqual([
      { serverId: "s2", label: "Host s2", message: "Paseo host is disconnected: s2" },
    ]);
  });

  it("rejects only when every host failed, with the single host's own message", async () => {
    const boom = source("s1", {
      listWorkspaces: async () => {
        throw new Error("boom");
      },
    });
    await expect(loadWaiting([boom])).rejects.toThrow("boom");
    await expect(
      loadWaiting([boom, source("s2", { listFlagged: () => Promise.reject(new Error("down")) })]),
    ).rejects.toThrow("Host s1: boom; Host s2: down");
  });

  it("lists a host whose Herald cannot be asked from Paseo's flags alone, marked as without Herald", async () => {
    const down = source("s2", {
      listAttention: () => Promise.reject(new Error("no such RPC")),
      listFlagged: async () => [flagged()],
    });
    const none = source("s3", { listAttention: null, listFlagged: async () => [flagged({ id: "a4" })] });
    const waiting = await loadWaiting([down, none]);
    expect(waiting.failures).toEqual([]);
    expect(waiting.rows.map((row) => [row.serverId, row.heraldHost, row.entry])).toEqual([
      ["s2", false, null],
      ["s3", false, null],
    ]);
  });

  it("is the single-host list for one host", async () => {
    const waiting = await loadWaiting([
      source("only", {
        listAttention: async () => [entry()],
        listFlagged: async () => [flagged({ attentionReason: "finished" })],
      }),
    ]);
    expect(waiting.hostCount).toBe(1);
    expect(waiting.rows.map((row) => row.agentId)).toEqual(["a1"]);
    expect(waiting.rows[0]?.heraldHost).toBe(true);
  });
});

describe("remoteHostKeys", () => {
  const hosts = [
    { serverId: "s2", label: "Box", status: "online" as const },
    { serverId: "s1", label: "Mac", status: "online" as const },
    { serverId: "s3", label: "Away", status: "offline" as const },
    { serverId: "s4", label: "Slow", status: "connecting" as const },
  ];

  it("lists the other online hosts only, in a stable order", () => {
    const keys = remoteHostKeys(hosts, "s1");
    expect(keys.map((key) => splitHostKey(key))).toEqual([{ serverId: "s2", label: "Box" }]);
    expect(remoteHostKeys([...hosts].reverse(), "s9").map((key) => splitHostKey(key).serverId)).toEqual(["s1", "s2"]);
  });

  it("is empty with one host, or with no host API at all", () => {
    expect(remoteHostKeys([hosts[1]!], "s1")).toEqual([]);
    expect(remoteHostKeys([], "s1")).toEqual([]);
  });

  it("keeps a label that contains the separator whole", () => {
    const [key] = remoteHostKeys([{ serverId: "s2", label: "a\u0000b", status: "online" }], "s1");
    expect(splitHostKey(key ?? "")).toEqual({ serverId: "s2", label: "a\u0000b" });
  });
});
