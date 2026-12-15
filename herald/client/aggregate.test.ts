import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AttentionEntry } from "../shared/herald";
import {
  combineWaiting,
  fetchAllPages,
  remoteHostKeys,
  settle,
  splitHostKey,
  withTimeout,
  type HostState,
  type Page,
  type Settled,
} from "./aggregate";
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

const pending: Settled<never> = { status: "pending" };

function ok<T>(data: T): Settled<T> {
  return { status: "success", data };
}

function failed(message: string): Settled<never> {
  return { status: "error", message };
}

function host(serverId: string, overrides: Partial<HostState> = {}): HostState {
  return {
    serverId,
    label: `Host ${serverId}`,
    flags: ok([]),
    workspaces: ok([]),
    attention: ok([]),
    ...overrides,
  };
}

describe("combineWaiting", () => {
  it("joins and sorts rows of every host, newest first, each tagged with its host", () => {
    const { waiting } = combineWaiting([
      host("s1", { attention: ok([entry({ createdAt: "2026-10-07T10:00:00.000Z" })]) }),
      host("s2", {
        attention: ok([entry({ eventId: "e2", createdAt: "2026-10-07T12:00:00.000Z" })]),
        flags: ok([flagged({ id: "a3", at: "2026-10-07T11:00:00.000Z" })]),
      }),
    ]);
    expect(waiting?.rows.map((row) => [row.serverId, row.agentId, row.hostLabel])).toEqual([
      ["s2", "a1", "Host s2"],
      ["s2", "a3", "Host s2"],
      ["s1", "a1", "Host s1"],
    ]);
    expect(waiting?.hostCount).toBe(2);
    expect(waiting?.failures).toEqual([]);
    expect(waiting?.loading).toBe(false);
  });

  it("publishes host A's rows while host B has not answered at all", () => {
    const { waiting, error } = combineWaiting([
      host("A", { attention: ok([entry()]) }),
      host("B", { flags: pending, workspaces: pending, attention: pending }),
    ]);
    expect(error).toBeNull();
    expect(waiting?.rows.map((row) => row.serverId)).toEqual(["A"]);
    expect(waiting?.loading).toBe(true);
  });

  it("publishes a host's flags before its slow Herald entries arrive, then joins them in", () => {
    const flagsOnly = combineWaiting([host("A", { flags: ok([flagged()]), attention: pending })]).waiting;
    expect(flagsOnly?.rows.map((row) => [row.agentId, row.herald, row.entry])).toEqual([["a2", "loading", null]]);
    const joined = combineWaiting([
      host("A", { flags: ok([flagged({ id: "a1" })]), attention: ok([entry()]) }),
    ]).waiting;
    expect(joined?.rows.map((row) => [row.agentId, row.herald, row.entry?.eventId])).toEqual([["a1", "ok", "e1"]]);
  });

  it("is not ready, and not an error, while the only host is still loading", () => {
    expect(combineWaiting([host("A", { flags: pending, attention: pending })])).toEqual({ waiting: null, error: null });
    expect(combineWaiting([])).toEqual({ waiting: null, error: null });
  });

  it("keeps the same agent id on two hosts as two rows", () => {
    const { waiting } = combineWaiting([
      host("s1", { attention: ok([entry()]) }),
      host("s2", { attention: ok([entry()]) }),
    ]);
    expect(waiting?.rows).toHaveLength(2);
    expect(new Set(waiting?.rows.map((row) => row.serverId))).toEqual(new Set(["s1", "s2"]));
  });

  it("keeps workspace titles of the same id apart by host", () => {
    const { waiting } = combineWaiting([
      host("s1", { workspaces: ok([{ id: "w1", title: "Mac work" }]) }),
      host("s2", { workspaces: ok([{ id: "w1", title: "Box work" }]) }),
    ]);
    expect(waiting?.workspaceNames).toEqual({
      [workspaceKey("s1", "w1")]: "Mac work",
      [workspaceKey("s2", "w1")]: "Box work",
    });
  });

  it("lists the hosts that answered when one fails, and reports the one that did not", () => {
    const { waiting, error } = combineWaiting([
      host("s1", { attention: ok([entry()]) }),
      host("s2", { flags: failed("Paseo host is disconnected: s2") }),
    ]);
    expect(error).toBeNull();
    expect(waiting?.rows.map((row) => row.serverId)).toEqual(["s1"]);
    expect(waiting?.failures).toEqual([
      { serverId: "s2", label: "Host s2", message: "Paseo host is disconnected: s2", kind: "agents" },
    ]);
  });

  it("reports an error only when every host failed, with the single host's own message", () => {
    expect(combineWaiting([host("s1", { flags: failed("boom"), attention: failed("no herald") })])).toEqual({
      waiting: null,
      error: "boom",
    });
    expect(
      combineWaiting([
        host("s1", { flags: failed("boom"), attention: ok(null) }),
        host("s2", { flags: failed("down"), attention: failed("no herald") }),
      ]).error,
    ).toBe("Host s1: boom; Host s2: down");
  });

  it("is not a terminal error while any host's Herald is still pending, and keeps what failed in failures", () => {
    const { waiting, error } = combineWaiting([
      host("s1", { flags: failed("boom"), attention: failed("no herald") }),
      host("s2", { flags: failed("down"), attention: pending }),
    ]);
    expect(error).toBeNull();
    expect(waiting?.loading).toBe(true);
    expect(waiting?.definitive).toBe(false);
    expect(waiting?.rows).toEqual([]);
    expect(waiting?.failures.filter((failure) => failure.kind === "agents").map((failure) => failure.serverId)).toEqual(["s1", "s2"]);
  });

  it("keeps a host's rows when only its workspace titles or Herald's entries failed", () => {
    const { waiting } = combineWaiting([
      host("s1", { flags: ok([flagged()]), workspaces: failed("no workspaces"), attention: failed("timed out") }),
      host("s2", { flags: ok([flagged({ id: "a4" })]), attention: ok(null) }),
    ]);
    expect(waiting?.failures).toEqual([
      { serverId: "s1", label: "Host s1", message: "timed out", kind: "herald" },
    ]);
    // Equal times tie-break on the row key, so s1 comes first.
    expect(waiting?.rows.map((row) => [row.serverId, row.herald, row.entry])).toEqual([
      ["s1", "unavailable", null],
      ["s2", "absent", null],
    ]);
    expect(waiting?.workspaceNames).toEqual({});
  });

  it("is the single-host list for one host", () => {
    const { waiting } = combineWaiting([
      host("only", { attention: ok([entry()]), flags: ok([flagged({ attentionReason: "finished" })]) }),
    ]);
    expect(waiting?.hostCount).toBe(1);
    expect(waiting?.rows.map((row) => row.agentId)).toEqual(["a1"]);
    expect(waiting?.rows[0]?.herald).toBe("ok");
  });
});

describe("combineWaiting: a flags listing cut short of its end", () => {
  it("keeps the rows it has, is not definitive, and says some agents may be missing", () => {
    const { waiting, error } = combineWaiting([host("A", { flags: ok([flagged()]), flagsTruncated: true })]);
    expect(error).toBeNull();
    expect(waiting?.rows.map((row) => row.agentId)).toEqual(["a2"]);
    expect(waiting?.definitive).toBe(false);
    expect(waiting?.failures).toEqual([
      { serverId: "A", label: "Host A", message: "more agents are flagged than could be listed", kind: "truncated" },
    ]);
  });

  it("is never definitive when empty, so the panel cannot claim nothing is waiting", () => {
    const { waiting } = combineWaiting([host("A", { flags: ok([]), flagsTruncated: true })]);
    expect(waiting?.rows).toEqual([]);
    expect(waiting?.definitive).toBe(false);
  });

  it("marks only the host that was cut short", () => {
    const { waiting } = combineWaiting([
      host("A", { flags: ok([flagged()]), flagsTruncated: true }),
      host("B", { flags: ok([flagged({ id: "a5" })]) }),
    ]);
    expect(waiting?.failures.map((failure) => failure.serverId)).toEqual(["A"]);
    expect(waiting?.rows).toHaveLength(2);
  });

  it("is definitive again once a complete listing replaces it", () => {
    const { waiting } = combineWaiting([host("A", { flags: ok([]), flagsTruncated: false })]);
    expect(waiting?.definitive).toBe(true);
  });
});

describe("combineWaiting: sources that arrive or fail independently", () => {
  const finishedEntry = entry({ agentId: "a9", reason: "finished", eventId: "e9" });

  it("surfaces a Herald card while the flags list is still pending", () => {
    const { waiting } = combineWaiting([host("A", { flags: pending, attention: ok([finishedEntry]) })]);
    expect(waiting?.rows.map((row) => row.agentId)).toEqual(["a9"]);
    expect(waiting?.loading).toBe(true);
    expect(waiting?.definitive).toBe(false);
  });

  it("surfaces a Herald card when the flags list failed, and reports the failure", () => {
    const { waiting, error } = combineWaiting([host("A", { flags: failed("flags down"), attention: ok([finishedEntry]) })]);
    expect(error).toBeNull();
    expect(waiting?.rows.map((row) => row.agentId)).toEqual(["a9"]);
    expect(waiting?.failures).toEqual([
      { serverId: "A", label: "Host A", message: "flags down", kind: "agents" },
    ]);
    expect(waiting?.definitive).toBe(false);
  });

  it("is not a definitive empty list while only finished flags are in and Herald's entries are pending", () => {
    const { waiting } = combineWaiting([
      host("A", { flags: ok([flagged({ attentionReason: "finished" })]), attention: pending }),
    ]);
    expect(waiting?.rows).toEqual([]);
    expect(waiting?.loading).toBe(true);
    expect(waiting?.definitive).toBe(false);
  });

  it("is definitive only once every source on every host has answered cleanly", () => {
    expect(combineWaiting([host("A")]).waiting?.definitive).toBe(true);
    expect(combineWaiting([host("A"), host("B", { attention: pending })]).waiting?.definitive).toBe(false);
    expect(combineWaiting([host("A"), host("B", { attention: failed("timed out") })]).waiting?.definitive).toBe(false);
    // No Herald on a host is an answer: Paseo's flags are then all there is.
    expect(combineWaiting([host("A", { attention: ok(null) })]).waiting?.definitive).toBe(true);
  });

  it("lists the other host's rows and reports Herald timing out on one", () => {
    const { waiting } = combineWaiting([
      host("A", { attention: ok([entry()]) }),
      host("B", { flags: ok([flagged({ id: "b1" })]), attention: failed("Herald timed out") }),
    ]);
    expect(waiting?.rows.map((row) => [row.serverId, row.herald])).toEqual(
      expect.arrayContaining([["A", "ok"], ["B", "unavailable"]]),
    );
    expect(waiting?.failures).toEqual([{ serverId: "B", label: "Host B", message: "Herald timed out", kind: "herald" }]);
  });

  it("still reports an error, and no spinner state, when every host failed outright", () => {
    expect(combineWaiting([host("A", { flags: failed("down"), attention: failed("down too") })]).error).toBe("down");
  });
});

describe("combineWaiting: a refresh that failed after a good answer", () => {
  it("keeps the last flags but reports the failed refresh, never presenting them as current", () => {
    const { waiting } = combineWaiting([
      host("A", { flags: { status: "success", data: [flagged()], stale: "socket closed" } }),
    ]);
    expect(waiting?.rows.map((row) => row.agentId)).toEqual(["a2"]);
    expect(waiting?.failures).toEqual([
      { serverId: "A", label: "Host A", message: "socket closed (showing the last list)", kind: "agents" },
    ]);
    expect(waiting?.definitive).toBe(false);
  });

  it("marks the host's summaries unavailable when only Herald's refresh failed", () => {
    const { waiting } = combineWaiting([
      host("A", {
        flags: ok([flagged()]),
        attention: { status: "success", data: [entry({ agentId: "a1" })], stale: "timed out" },
      }),
    ]);
    expect(waiting?.rows.map((row) => [row.agentId, row.herald, row.entry?.eventId ?? null])).toEqual(
      expect.arrayContaining([["a1", "unavailable", "e1"], ["a2", "unavailable", null]]),
    );
    expect(waiting?.failures).toHaveLength(1);
    expect(waiting?.definitive).toBe(false);
  });

  it("does not turn a stale answer into the all-hosts-failed error", () => {
    const { waiting, error } = combineWaiting([
      host("A", { flags: { status: "success", data: [], stale: "down" } }),
    ]);
    expect(error).toBeNull();
    expect(waiting).not.toBeNull();
  });
});

describe("fetchAllPages", () => {
  function pages(...chunks: string[][]): (cursor: string | undefined) => Promise<Page<string>> {
    return async function listPage(cursor) {
      const index = cursor === undefined ? 0 : Number(cursor);
      return {
        entries: chunks[index] ?? [],
        pageInfo: {
          hasMore: index + 1 < chunks.length,
          nextCursor: index + 1 < chunks.length ? String(index + 1) : null,
        },
      };
    };
  }

  it("follows the cursor, so a waiting agent on page two is found", async function () {
    const all = await fetchAllPages(pages(["a1", "a2"], ["a3"]));
    expect(all).toEqual({ items: ["a1", "a2", "a3"], truncated: false });
  });

  it("passes each page's cursor to the next request, and none to the first", async function () {
    const seen: (string | undefined)[] = [];
    const inner = pages(["a"], ["b"], ["c"]);
    await fetchAllPages(async function spy(cursor) {
      seen.push(cursor);
      return inner(cursor);
    });
    expect(seen).toEqual([undefined, "1", "2"]);
  });

  it("stops on a repeated cursor instead of re-reading the same page until the cap", async function () {
    let calls = 0;
    const all = await fetchAllPages(async function stuck() {
      calls += 1;
      return { entries: [calls], pageInfo: { hasMore: true, nextCursor: "same" } };
    });
    expect(calls).toBe(2);
    expect(all).toEqual({ items: [1, 2], truncated: true });
  });

  it("stops at the page cap however much the daemon claims is left", async function () {
    let calls = 0;
    const all = await fetchAllPages(async function endless() {
      calls += 1;
      return { entries: [calls], pageInfo: { hasMore: true, nextCursor: String(calls) } };
    }, 3);
    expect(all).toEqual({ items: [1, 2, 3], truncated: true });
    expect(calls).toBe(3);
  });

  it("stops when a page says there is more but gives no cursor", async function () {
    const all = await fetchAllPages(async function odd() {
      return { entries: ["x"], pageInfo: { hasMore: true, nextCursor: null } };
    });
    expect(all).toEqual({ items: ["x"], truncated: true });
  });

  it("is not truncated when the last page falls exactly on the cap", async function () {
    const all = await fetchAllPages(pages(["a"], ["b"]), 2);
    expect(all).toEqual({ items: ["a", "b"], truncated: false });
  });
});

describe("withTimeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes a prompt answer through", async function () {
    await expect(withTimeout(Promise.resolve(7), 1_000, "Herald")).resolves.toBe(7);
  });

  it("rejects a call that has not answered in time, so an optional call cannot stall its host", async function () {
    const stalled = withTimeout(new Promise<number>(() => undefined), 1_000, "Herald");
    const assertion = expect(stalled).rejects.toThrow("Herald timed out");
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
  });

  it("passes a failure through, and leaves no timer running", async function () {
    await expect(withTimeout(Promise.reject(new Error("no such RPC")), 1_000, "Herald")).rejects.toThrow("no such RPC");
    expect(vi.getTimerCount()).toBe(0);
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
    expect(remoteHostKeys([hosts[1] as (typeof hosts)[number]], "s1")).toEqual([]);
    expect(remoteHostKeys([], "s1")).toEqual([]);
  });

  it("keeps a label that contains the separator whole", () => {
    const [key] = remoteHostKeys([{ serverId: "s2", label: "a\u0000b", status: "online" }], "s1");
    expect(splitHostKey(key ?? "")).toEqual({ serverId: "s2", label: "a\u0000b" });
  });
});

describe("settle", () => {
  it("is pending with nothing, success with data, and error without data", () => {
    expect(settle({ data: undefined, status: "pending", error: null })).toEqual({ status: "pending" });
    expect(settle({ data: [1], status: "success", error: null })).toEqual({ status: "success", data: [1] });
    expect(settle({ data: undefined, status: "error", error: new Error("boom") })).toEqual({
      status: "error",
      message: "boom",
    });
  });

  it("does not let cached data hide a refetch that failed: the data stays, marked stale", () => {
    expect(settle({ data: [1], status: "error", error: new Error("socket closed") })).toEqual({
      status: "success",
      data: [1],
      stale: "socket closed",
    });
  });

  it("stringifies a non-Error failure", () => {
    expect(settle({ data: undefined, status: "error", error: "plain" })).toEqual({ status: "error", message: "plain" });
  });
});
