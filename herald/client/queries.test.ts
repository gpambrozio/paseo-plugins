import { QueriesObserver, QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AttentionEntry } from "../shared/herald";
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

function entriesOf(label: string): AttentionEntry[] {
  return [{ headline: label }] as unknown as AttentionEntry[];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>(function executor(res, rej) {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A host B whose query function asks whatever Herald the registry holds when it runs. */
function registryBacked() {
  const queryClient = new QueryClient();
  const hosts = createHeraldHosts({});
  const requests: string[] = [];
  const observer = new QueriesObserver(queryClient, [
    {
      queryKey: attentionKey("B"),
      queryFn: async function load() {
        const herald = hosts.find("B");
        requests.push(herald === null ? "none" : "asked");
        return herald === null ? null : herald.listAttention();
      },
      staleTime: Infinity,
      retry: false,
    },
  ]);
  let unsubscribe: () => void = () => undefined;
  return {
    queryClient,
    hosts,
    requests,
    /** Mounts the observer, which starts the first request against whatever the registry holds. */
    start() {
      unsubscribe = observer.subscribe(() => undefined);
    },
    data: () => queryClient.getQueryData<AttentionEntry[] | null>(attentionKey("B")),
    state: () => queryClient.getQueryState(attentionKey("B")),
    stop() {
      unsubscribe();
    },
  };
}

function withListing(serverId: string, listing: () => Promise<AttentionEntry[]>): HeraldInstance {
  return { ...instance(serverId), listAttention: listing };
}

describe("a registry change while the first attention request is still in flight", () => {
  let rig: ReturnType<typeof registryBacked> | null = null;
  let release: (() => void) | null = null;

  afterEach(() => {
    release?.();
    release = null;
    rig?.stop();
    rig = null;
  });

  it("starts the replacement fetch, and the retired request's late answer cannot overwrite it", async function () {
    rig = registryBacked();
    const first = deferred<AttentionEntry[]>();
    const leave = rig.hosts.register(withListing("B", () => first.promise));
    release = bindRosterInvalidation(rig.queryClient, rig.hosts);
    rig.start();
    await settle();
    expect(rig.data()).toBeUndefined();

    leave();
    rig.hosts.register(withListing("B", async function replacement() {
      return entriesOf("replacement");
    }));
    await settle();
    expect(rig.data()).toEqual(entriesOf("replacement"));

    first.resolve(entriesOf("retired"));
    await settle();
    expect(rig.data()).toEqual(entriesOf("replacement"));
    expect(rig.state()?.status).toBe("success");
  });

  it("does not mark the replacement unavailable when the retired request fails or times out later", async function () {
    rig = registryBacked();
    const first = deferred<AttentionEntry[]>();
    const leave = rig.hosts.register(withListing("B", () => first.promise));
    release = bindRosterInvalidation(rig.queryClient, rig.hosts);
    rig.start();
    await settle();

    leave();
    rig.hosts.register(withListing("B", async function replacement() {
      return entriesOf("replacement");
    }));
    await settle();
    first.reject(new Error("Herald timed out"));
    await settle();
    expect(rig.data()).toEqual(entriesOf("replacement"));
    expect(rig.state()?.status).toBe("success");
    expect(rig.state()?.error).toBeNull();
  });

  it("returns a cancelled first load to pending, not to an error, while the replacement runs", async function () {
    rig = registryBacked();
    const first = deferred<AttentionEntry[]>();
    const second = deferred<AttentionEntry[]>();
    const leave = rig.hosts.register(withListing("B", () => first.promise));
    release = bindRosterInvalidation(rig.queryClient, rig.hosts);
    rig.start();
    await settle();
    leave();
    rig.hosts.register(withListing("B", () => second.promise));
    await settle();
    expect(rig.state()?.status).toBe("pending");
    expect(rig.state()?.fetchStatus).toBe("fetching");
    second.resolve(entriesOf("replacement"));
    await settle();
    expect(rig.data()).toEqual(entriesOf("replacement"));
  });

  it("keeps established data on screen while the replacement loads, and replaces it on arrival", async function () {
    rig = registryBacked();
    const leave = rig.hosts.register(withListing("B", async function old() {
      return entriesOf("old");
    }));
    release = bindRosterInvalidation(rig.queryClient, rig.hosts);
    rig.start();
    await settle();
    expect(rig.data()).toEqual(entriesOf("old"));

    const next = deferred<AttentionEntry[]>();
    leave();
    rig.hosts.register(withListing("B", () => next.promise));
    await settle();
    expect(rig.data()).toEqual(entriesOf("old"));
    expect(rig.state()?.status).toBe("success");
    next.resolve(entriesOf("new"));
    await settle();
    expect(rig.data()).toEqual(entriesOf("new"));
  });
});

describe("two consumers on one QueryClient", () => {
  let rig: ReturnType<typeof registryBacked> | null = null;

  afterEach(() => {
    rig?.stop();
    rig = null;
  });

  it("install one roster subscription, so one registry event runs one refetch", async function () {
    rig = registryBacked();
    const subscribe = vi.spyOn(rig.hosts, "subscribeRoster");
    const releaseSidebar = bindRosterInvalidation(rig.queryClient, rig.hosts);
    const releaseScreen = bindRosterInvalidation(rig.queryClient, rig.hosts);
    expect(subscribe).toHaveBeenCalledTimes(1);
    rig.start();
    await settle();
    const before = rig.requests.length;

    rig.hosts.register(withListing("B", async function listing() {
      return entriesOf("b");
    }));
    await settle();
    expect(rig.requests.length - before).toBe(1);

    releaseSidebar();
    rig.hosts.register(withListing("B", async function again() {
      return entriesOf("b2");
    }));
    await settle();
    expect(rig.requests.length - before).toBe(2);

    releaseScreen();
    rig.hosts.register(withListing("B", async function afterRelease() {
      return entriesOf("b3");
    }));
    await settle();
    expect(rig.requests.length - before).toBe(2);
  });

  it("subscribe again after every consumer has released, and a released callback is idempotent", async function () {
    rig = registryBacked();
    const subscribe = vi.spyOn(rig.hosts, "subscribeRoster");
    const first = bindRosterInvalidation(rig.queryClient, rig.hosts);
    first();
    first();
    const second = bindRosterInvalidation(rig.queryClient, rig.hosts);
    expect(subscribe).toHaveBeenCalledTimes(2);
    second();
  });

  it("keep separate bindings for separate query clients", async function () {
    rig = registryBacked();
    const subscribe = vi.spyOn(rig.hosts, "subscribeRoster");
    const other = new QueryClient();
    const a = bindRosterInvalidation(rig.queryClient, rig.hosts);
    const b = bindRosterInvalidation(other, rig.hosts);
    expect(subscribe).toHaveBeenCalledTimes(2);
    a();
    b();
  });
});
