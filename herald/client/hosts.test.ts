import type { PluginClientContext } from "@getpaseo/plugin/client";
import { describe, expect, it } from "vitest";

import type { Announcer } from "./announcer";
import { createHeraldHosts, serverIdOf, type HeraldInstance } from "./hosts";

function instance(serverId: string | null): HeraldInstance {
  return {
    serverId: () => serverId,
    listAttention: async () => [],
    announcer: () => ({}) as Announcer,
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
