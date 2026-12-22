/**
 * One agents observation per host, shared by every consumer that wants to hear that host.
 *
 * The sidebar row and the screen both nudge their lists from Paseo's agent stream, and each used to
 * open its own observation per online host and reopen all of them whenever the set of hosts
 * changed. A single laptop disconnecting then cost every healthy host a fresh daemon snapshot,
 * twice. Here a watch is keyed by server id and reference-counted: a consumer acquires the hosts it
 * wants, and releasing one host closes only that host's observation once nobody else holds it.
 *
 * No SDK import, so the tests drive it with a fake opener.
 */
import { watchAgents, type PaseoSource } from "./agents";

export type WatchOpener = (source: PaseoSource, onChange: () => void) => () => void;

interface SharedWatch {
  refs: number;
  listeners: Set<() => void>;
  stop: () => void;
}

export type WatchTable = Map<string, SharedWatch>;

export const sharedWatches: WatchTable = new Map();

/**
 * Holds the watch on serverId for one consumer, opening it if nobody holds it yet, and returns
 * the release. onChange is called for every agent update that host reports, for as long as the
 * release has not run. Releasing twice does nothing.
 */
export function acquireWatch(
  table: WatchTable,
  serverId: string,
  source: PaseoSource,
  onChange: () => void,
  open: WatchOpener = watchAgents,
): () => void {
  let watch = table.get(serverId);
  if (watch === undefined) {
    const listeners = new Set<() => void>();
    watch = {
      refs: 0,
      listeners,
      stop: open(source, function changed() {
        [...listeners].forEach((listener) => {
          try {
            listener();
          } catch (error) {
            console.warn("[herald] a watch listener threw", error);
          }
        });
      }),
    };
    table.set(serverId, watch);
  }
  const held = watch;
  held.refs += 1;
  held.listeners.add(onChange);
  let released = false;
  return function release() {
    if (released) return;
    released = true;
    held.listeners.delete(onChange);
    held.refs -= 1;
    if (held.refs === 0) {
      held.stop();
      if (table.get(serverId) === held) table.delete(serverId);
    }
  };
}
