import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { Announcer } from "./announcer";
import { describe, expect, it, vi } from "vitest";

import { createHeraldHosts, instanceFor, serverIdOf, type HeraldInstance } from "./hosts";

function instance(serverId: string | null, stopPlayback: () => void = () => undefined): HeraldInstance {
  return {
    stopPlayback,
    serverId: () => serverId,
    listAttention: async function listAttention() {
      return [];
    },
    replay: { speakEntry: async () => null, speakText: async () => null },
  };
}

describe("the shared host registry", () => {
  it("finds an instance by server id, and none for a host without Herald", () => {
    const hosts = createHeraldHosts({});
    const mac = instance("s1");
    const box = instance("s2");
    hosts.register(mac);
    hosts.register(box);
    expect(hosts.find("s1")).toBe(mac);
    expect(hosts.find("s2")).toBe(box);
    expect(hosts.find("s3")).toBeNull();
  });

  it("is one registry for every evaluation of the bundle on the same root", () => {
    const root = {};
    const first = createHeraldHosts(root);
    const second = createHeraldHosts(root);
    const mac = instance("s1");
    first.register(mac);
    expect(second.find("s1")).toBe(mac);
    expect(createHeraldHosts({}).find("s1")).toBeNull();
  });

  it("removes exactly the instance that registered, and nothing on a second cleanup", () => {
    const hosts = createHeraldHosts({});
    const old = instance("s1");
    const reloaded = instance("s1");
    const unregisterOld = hosts.register(old);
    hosts.register(reloaded);
    unregisterOld();
    unregisterOld();
    expect(hosts.size()).toBe(1);
    expect(hosts.find("s1")).toBe(reloaded);
  });

  it("leaves nothing behind once every instance has cleaned up", () => {
    const hosts = createHeraldHosts({});
    const cleanups = [instance("s1"), instance("s2")].map((one) => hosts.register(one));
    cleanups.forEach((cleanup) => cleanup());
    expect(hosts.size()).toBe(0);
    expect(hosts.find("s1")).toBeNull();
  });

  it("does not match an instance whose host is not known yet", () => {
    const hosts = createHeraldHosts({});
    hosts.register(instance(null));
    expect(hosts.find("s1")).toBeNull();
  });

  it("tells roster subscribers which host registered or left, and the version moves with it", () => {
    const hosts = createHeraldHosts({});
    const seen: (string | null)[] = [];
    const unsubscribe = hosts.subscribeRoster((serverId) => {
      seen.push(serverId);
    });
    const start = hosts.rosterVersion();
    const leave = hosts.register(instance("s2"));
    expect(seen).toEqual(["s2"]);
    expect(hosts.rosterVersion()).toBe(start + 1);
    leave();
    expect(seen).toEqual(["s2", "s2"]);
    // A second cleanup changes nothing, so it says nothing.
    leave();
    expect(seen).toHaveLength(2);
    hosts.register(instance(null));
    expect(seen).toEqual(["s2", "s2", null]);
    unsubscribe();
    hosts.register(instance("s3"));
    expect(seen).toHaveLength(3);
  });

  it("lets a view that mounted before a host's Herald loaded find it once it registers", () => {
    const root = {};
    const view = createHeraldHosts(root);
    let seen: HeraldInstance | null = null;
    view.subscribeRoster(() => {
      seen = view.find("s2");
    });
    const late = instance("s2");
    createHeraldHosts(root).register(late);
    expect(seen).toBe(late);
  });

  it("keeps a throwing roster listener from stranding the registration or silencing the others", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const hosts = createHeraldHosts({});
    let heard = 0;
    hosts.subscribeRoster(() => {
      throw new Error("listener bug");
    });
    hosts.subscribeRoster(() => {
      heard += 1;
    });
    const mac = instance("s1");
    const unregister = hosts.register(mac);
    expect(typeof unregister).toBe("function");
    expect(hosts.find("s1")).toBe(mac);
    expect(heard).toBe(1);
    unregister();
    expect(hosts.size()).toBe(0);
    vi.restoreAllMocks();
  });

  it("tells mute subscribers once per change, and never the roster's", () => {
    const root = {};
    const first = createHeraldHosts(root);
    const second = createHeraldHosts(root);
    let mutes = 0;
    let roster = 0;
    second.subscribeMute(() => {
      mutes += 1;
    });
    second.subscribeRoster(() => {
      roster += 1;
    });
    const version = first.rosterVersion();
    first.setMuted(true);
    first.setMuted(true);
    expect(mutes).toBe(1);
    expect(second.isMuted()).toBe(true);
    first.setMuted(false);
    expect(mutes).toBe(2);
    expect(roster).toBe(0);
    expect(first.rosterVersion()).toBe(version);
  });

  it("stops every registered instance's playback when muted, whichever bundle muted, and keeps them registered", () => {
    const root = {};
    const stoppedA = vi.fn();
    const stoppedB = vi.fn();
    const hostsA = createHeraldHosts(root);
    const hostsB = createHeraldHosts(root);
    hostsA.register(instance("A", stoppedA));
    hostsB.register(instance("B", stoppedB));
    hostsA.setMuted(true);
    expect(stoppedA).toHaveBeenCalledTimes(1);
    expect(stoppedB).toHaveBeenCalledTimes(1);
    expect(hostsA.size()).toBe(2);
    // Unmuting stops nothing, and a repeated mute is not a change.
    hostsA.setMuted(false);
    hostsB.setMuted(true);
    expect(stoppedA).toHaveBeenCalledTimes(2);
    expect(stoppedB).toHaveBeenCalledTimes(2);
  });

  it("isolates one instance's failure to stop playback from the others", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const hosts = createHeraldHosts({});
    const reached = vi.fn();
    hosts.register(
      instance("A", () => {
        throw new Error("audio element gone");
      }),
    );
    hosts.register(instance("B", reached));
    hosts.setMuted(true);
    expect(reached).toHaveBeenCalledTimes(1);
    expect(hosts.isMuted()).toBe(true);
    vi.restoreAllMocks();
  });

  it("shares one mute flag across hosts", () => {
    const root = {};
    createHeraldHosts(root).setMuted(true);
    expect(createHeraldHosts(root).isMuted()).toBe(true);
    expect(createHeraldHosts({}).isMuted()).toBe(false);
  });
});

describe("serverIdOf", () => {
  function client(address: () => { serverId: string }): Pick<PluginClientContext, "paseo"> {
    return {
      paseo: { agents: { ref: () => ({ get address() { return address(); } }) } },
    } as unknown as Pick<PluginClientContext, "paseo">;
  }

  it("reads the host's id from an agent handle's address", () => {
    expect(serverIdOf(client(() => ({ serverId: "srv_mac" })))).toBe("srv_mac");
  });

  it("is null before the connection has said who it is", () => {
    expect(
      serverIdOf(
        client(() => {
          throw new Error("Connect to a host before obtaining an agent address");
        }),
      ),
    ).toBeNull();
    expect(serverIdOf(client(() => ({ serverId: "" })))).toBeNull();
  });
});

describe("a registered instance's host", () => {
  it("comes only from its own client, and stays that host when looked up after another host is shown", () => {
    const root = {};
    const hosts = createHeraldHosts(root);
    const clientA = {
      paseo: { agents: { ref: () => ({ address: { serverId: "A" } }) } },
      rpc: async function rpc() {
        return { entries: [] };
      },
    } as unknown as PluginClientContext;
    const announcer = { stopPlayback: () => undefined, speakEntry: async () => null, speakText: async () => null } as unknown as Announcer;
    const a = instanceFor(clientA, announcer);
    hosts.register(a);
    // Nothing a mounted component reports can rename A: the registry has no such override.
    expect(hosts.find("A")).toBe(a);
    expect(hosts.find("B")).toBeNull();
    expect(Object.keys(a.replay).sort()).toEqual(["speakEntry", "speakText"]);
    expect("announcer" in a).toBe(false);
  });

  it("replays through the host's own announcer without ever forcing speech", async () => {
    const calls: unknown[] = [];
    const announcer = {
      stopPlayback: () => undefined,
      speakEntry: async function speakEntry(e: unknown) {
        calls.push(["entry", e]);
        return null;
      },
      speakText: async function speakText(text: string, options?: unknown) {
        calls.push(["text", text, options]);
        return null;
      },
    } as unknown as Announcer;
    const clientA = {
      paseo: { agents: { ref: () => ({ address: { serverId: "A" } }) } },
    } as unknown as PluginClientContext;
    const a = instanceFor(clientA, announcer);
    await a.replay.speakText("hello");
    expect(calls).toEqual([["text", "hello", undefined]]);
  });
});
