/**
 * Herald across hosts: what the app's several evaluations of this bundle share.
 *
 * Paseo evaluates the plugin's client bundle once per connected host that has the plugin
 * installed, each in its own module scope but the same JS runtime, and each `contribute(client)`
 * gets a `client` bound to *its* host. A component mounted from one of them reads that host only —
 * `useRpc` and `usePaseo` follow the host the app is showing — so the panel could see one host's
 * waiting list while the announcers of all of them spoke. This module is how a component reaches
 * the others: each `contribute` registers an instance here, on a slot of `globalThis` under a
 * `Symbol.for` key (the same trick as `firstmate/client/draft.ts`), and the panel looks a host's
 * instance up by server id.
 *
 * Module scope does not outlive the host's connection, and nor should a registered instance: the
 * entry's cleanup removes it, and the slot itself holds nothing else that outlives an app session
 * beyond the one shared mute flag.
 *
 * Pure apart from the root it is given, so the tests hand it a plain object.
 */
import type { PluginClientContext } from "@getpaseo/plugin/client";

import { listAttention, type AttentionEntry } from "../shared/herald";
import type { Announcer } from "./announcer";

/** One host's Herald, as the panel needs it. */
export interface HeraldInstance {
  /** The server id of the host this instance's bundle is connected to, or null while unknown. */
  serverId(): string | null;
  /** Herald's waiting entries on that host. Rejects when the host cannot be reached. */
  listAttention(): Promise<AttentionEntry[]>;
  /** The announcer speaking for that host. */
  announcer(): Announcer;
}

interface Shared {
  instances: Set<HeraldInstance>;
  /** Muted on this device: one flag for every host's announcer, not one per bundle. */
  muted: boolean;
  /** Bumped whenever an instance registers or leaves, so a view can tell the roster changed. */
  version: number;
  listeners: Set<() => void>;
}

/** A registered symbol, so every evaluation of the bundle names the same slot. */
const SLOT = Symbol.for("paseo.herald.hosts.v1");

function sharedOn(root: object): Shared {
  const existing = Reflect.get(root, SLOT) as Shared | undefined;
  if (existing !== undefined && existing.instances instanceof Set && existing.listeners instanceof Set) {
    return existing;
  }
  const created: Shared = { instances: new Set(), muted: false, version: 0, listeners: new Set() };
  Reflect.set(root, SLOT, created);
  return created;
}

export interface HeraldHosts {
  /** Makes `instance` findable; the returned cleanup removes exactly that instance. */
  register(instance: HeraldInstance): () => void;
  /** The instance connected to `serverId`, or null when Herald is not loaded there. */
  find(serverId: string): HeraldInstance | null;
  isMuted(): boolean;
  setMuted(muted: boolean): void;
  /**
   * Calls `listener` when the roster of instances or the mute flag changes — what
   * `useSyncExternalStore` needs, so every mounted view follows the one shared state.
   */
  subscribe(listener: () => void): () => void;
  /** Changes whenever the roster does; a snapshot for `subscribe`, and a key for what depends on it. */
  version(): number;
  /** How many instances are registered; for tests and diagnostics. */
  size(): number;
}

export function createHeraldHosts(root: object): HeraldHosts {
  const shared = sharedOn(root);
  function changed(): void {
    shared.version += 1;
    [...shared.listeners].forEach((listener) => listener());
  }
  return {
    register(instance) {
      shared.instances.add(instance);
      changed();
      return () => {
        if (shared.instances.delete(instance)) changed();
      };
    },
    find(serverId) {
      let found: HeraldInstance | null = null;
      shared.instances.forEach((instance) => {
        if (found === null && instance.serverId() === serverId) found = instance;
      });
      return found;
    },
    isMuted: () => shared.muted,
    setMuted(muted) {
      if (shared.muted === muted) return;
      shared.muted = muted;
      changed();
    },
    subscribe(listener) {
      shared.listeners.add(listener);
      return () => {
        shared.listeners.delete(listener);
      };
    },
    version: () => shared.version,
    size: () => shared.instances.size,
  };
}

/** The registry of this JS runtime. */
export const heraldHosts: HeraldHosts = createHeraldHosts(globalThis);

/**
 * A component of this bundle, mounted by the host it names, reports that host's id. It is the
 * app's own word for which host this is, so it outranks what `serverIdOf` derives.
 */
let notedServerId: string | null = null;

export function noteServerId(serverId: string): void {
  notedServerId = serverId;
}

/** An agent id no one has: `ref` only builds a handle, and the handle's address is read locally. */
const PROBE_AGENT = "herald-host-probe";

/**
 * The server id of the host a client is connected to, read from an agent handle's address — the
 * one place the SDK states it — without a request. Null before the connection has said who it is.
 */
export function serverIdOf(client: Pick<PluginClientContext, "paseo">): string | null {
  try {
    const id = client.paseo.agents.ref(PROBE_AGENT).address.serverId;
    return typeof id === "string" && id !== "" ? id : null;
  } catch {
    return null;
  }
}

/** The instance for this bundle's own `contribute`, ready to `register`. */
export function instanceFor(client: PluginClientContext, announcer: Announcer): HeraldInstance {
  let resolved: string | null = null;
  return {
    serverId() {
      if (notedServerId !== null) return notedServerId;
      resolved ??= serverIdOf(client);
      return resolved;
    },
    listAttention: async function listEntries() {
      return (await client.rpc(listAttention, {})).entries;
    },
    announcer() {
      return announcer;
    },
  };
}
