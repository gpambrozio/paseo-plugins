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

/** What another bundle may ask of a host's announcer: say one row again, never forced. */
export interface HeraldReplay {
  speakEntry(entry: AttentionEntry): Promise<string | null>;
  speakText(text: string): Promise<string | null>;
}

/** One host's Herald, as the panel needs it. */
export interface HeraldInstance {
  /** The server id of the host this instance's bundle is connected to, or null while unknown. */
  serverId(): string | null;
  /** Herald's waiting entries on that host. Rejects when the host cannot be reached. */
  listAttention(): Promise<AttentionEntry[]>;
  /**
   * Replays one of that host's rows in that host's voice. Only these two operations are shared:
   * the full announcer can also stop the host and force speech past the settings, which no other
   * bundle's row needs.
   */
  replay: HeraldReplay;
  /**
   * Stops whatever this bundle is playing right now — its own audio element and the renderer's Web
   * Speech — without ending the announcer, which keeps announcing. Each bundle owns its own audio
   * element, so a mute has to reach every one of them.
   */
  stopPlayback(): void;
}

interface Shared {
  instances: Set<HeraldInstance>;
  /** Muted on this device: one flag for every host's announcer, not one per bundle. */
  muted: boolean;
  /** Bumped whenever an instance registers or leaves, so a view can tell the roster changed. */
  rosterVersion: number;
  rosterListeners: Set<RosterListener>;
  muteListeners: Set<() => void>;
}

/** Told which host's instance registered or left; null when that instance does not know its host yet. */
export type RosterListener = (serverId: string | null) => void;

/** A registered symbol, so every evaluation of the bundle names the same slot. */
const SLOT = Symbol.for("paseo.herald.hosts.v1");

function sharedOn(root: object): Shared {
  const existing = Reflect.get(root, SLOT) as Shared | undefined;
  if (
    existing !== undefined &&
    existing.instances instanceof Set &&
    existing.rosterListeners instanceof Set &&
    existing.muteListeners instanceof Set
  ) {
    return existing;
  }
  const created: Shared = {
    instances: new Set(),
    muted: false,
    rosterVersion: 0,
    rosterListeners: new Set(),
    muteListeners: new Set(),
  };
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
   * Calls `listener` with the host whose Herald registered or left. Mute changes are not roster
   * changes and never reach it: a roster change re-asks one host's Herald, a mute re-asks no one.
   */
  subscribeRoster(listener: RosterListener): () => void;
  /** Changes whenever the roster does; the snapshot for `subscribeRoster`. */
  rosterVersion(): number;
  /** Calls `listener` when the shared mute flag changes. */
  subscribeMute(listener: () => void): () => void;
  /** How many instances are registered; for tests and diagnostics. */
  size(): number;
}

export function createHeraldHosts(root: object): HeraldHosts {
  const shared = sharedOn(root);
  /** One throwing listener must neither strand a registration nor silence the listeners after it. */
  function rosterChanged(instance: HeraldInstance): void {
    shared.rosterVersion += 1;
    let serverId: string | null = null;
    try {
      serverId = instance.serverId();
    } catch {
      serverId = null;
    }
    [...shared.rosterListeners].forEach((listener) => {
      try {
        listener(serverId);
      } catch (error) {
        console.warn("[herald] a roster listener threw", error);
      }
    });
  }
  return {
    register(instance) {
      shared.instances.add(instance);
      rosterChanged(instance);
      return () => {
        if (shared.instances.delete(instance)) rosterChanged(instance);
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
      // Muting silences what is being said, in every participating bundle, not just this one.
      if (muted) {
        [...shared.instances].forEach((instance) => {
          try {
            instance.stopPlayback();
          } catch (error) {
            console.warn("[herald] could not stop a host's playback", error);
          }
        });
      }
      [...shared.muteListeners].forEach((listener) => {
        try {
          listener();
        } catch (error) {
          console.warn("[herald] a mute listener threw", error);
        }
      });
    },
    subscribeRoster(listener) {
      shared.rosterListeners.add(listener);
      return () => {
        shared.rosterListeners.delete(listener);
      };
    },
    rosterVersion: () => shared.rosterVersion,
    subscribeMute(listener) {
      shared.muteListeners.add(listener);
      return () => {
        shared.muteListeners.delete(listener);
      };
    },
    size: () => shared.instances.size,
  };
}

/** The registry of this JS runtime. */
export const heraldHosts: HeraldHosts = createHeraldHosts(globalThis);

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
      // Only this bundle's own client says which host it serves. A mounted component's host
      // prop does not: Paseo can keep a popover mounted while handing it another host's props.
      resolved ??= serverIdOf(client);
      return resolved;
    },
    listAttention: async function listEntries() {
      return (await client.rpc(listAttention, {})).entries;
    },
    replay: {
      speakEntry: (entry) => announcer.speakEntry(entry),
      speakText: (text) => announcer.speakText(text),
    },
    stopPlayback() {
      announcer.stopPlayback();
    },
  };
}
