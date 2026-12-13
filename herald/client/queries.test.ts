import { QueriesObserver, QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Announcer } from "./announcer";
import { createHeraldHosts, type HeraldInstance } from "./hosts";
import { attentionKey, bindRosterInvalidation } from "./queries";

function instance(serverId: string | null): HeraldInstance {
  return {
    serverId: () => serverId,
    listAttention: async function listAttention() {
      return [];
    },
    announcer: () => ({}) as Announcer,
    stopPlayback: () => undefined,
  };
}

/** Real query observers over two hosts' attention queries, counting each host's fetches. */
function watch() {
  const queryClient = new QueryClient();
  const hosts = createHeraldHosts({});
  const fetches: Record<string, number> = { A: 0, B: 0 };
  const loaded: Record<string, string> = { A: "A summaries", B: "B summaries" };
  const observer = new QueriesObserver(queryClient, ["A", "B"].map((id) => ({
    queryKey: attentionKey(id),
    queryFn: async function load() {
      fetches[id] = (fetches[id] ?? 0) + 1;
      return `${loaded[id]} #${fetches[id]}`;
    },
    staleTime: Infinity,
  })));
  const unsubscribe = observer.subscribe(() => undefined);
  const stop = bindRosterInvalidation(queryClient, hosts);
  return {
    queryClient,
    hosts,
    fetches,
    data: () => ["A", "B"].map((id) => queryClient.getQueryData(attentionKey(id))),
    stop() {
      stop();
      unsubscribe();
    },
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

let current: ReturnType<typeof watch> | null = null;

afterEach(() => {
  current?.stop();
  current = null;
  vi.restoreAllMocks();
});

describe("attention queries against real observers", () => {
  it("loads each host once and keeps a stable key per host", async function () {
    current = watch();
    await settle();
    expect(current.fetches).toEqual({ A: 1, B: 1 });
    expect(attentionKey("A")).toEqual(attentionKey("A"));
    expect(attentionKey("A")).not.toEqual(attentionKey("B"));
  });

  it("refetches nothing, and clears nothing, when the user mutes", async function () {
    current = watch();
    await settle();
    const before = current.data();
    current.hosts.setMuted(true);
    current.hosts.setMuted(false);
    await settle();
    expect(current.fetches).toEqual({ A: 1, B: 1 });
    expect(current.data()).toEqual(before);
  });

  it("re-asks only host B when B registers, and leaves A's loaded summaries untouched", async function () {
    current = watch();
    await settle();
    const aBefore = current.queryClient.getQueryData(attentionKey("A"));
    current.hosts.register(instance("B"));
    await settle();
    expect(current.fetches).toEqual({ A: 1, B: 2 });
    expect(current.queryClient.getQueryData(attentionKey("A"))).toBe(aBefore);
  });

  it("re-asks only host B when B leaves, keeping its old entries on screen until the answer replaces them", async function () {
    current = watch();
    await settle();
    const leave = current.hosts.register(instance("B"));
    await settle();
    const bAfterRegister = current.fetches.B;
    leave();
    await settle();
    expect(current.fetches.A).toBe(1);
    expect(current.fetches.B).toBe((bAfterRegister ?? 0) + 1);
  });

  it("re-asks every host's Herald, discarding none, when the instance does not know its host yet", async function () {
    current = watch();
    await settle();
    current.hosts.register(instance(null));
    await settle();
    expect(current.fetches).toEqual({ A: 2, B: 2 });
    expect(current.data()).toEqual(["A summaries #2", "B summaries #2"]);
  });
});
