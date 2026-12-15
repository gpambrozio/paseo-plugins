/**
 * The waiting list's query keys, and what the host registry may invalidate. No SDK import, so the
 * tests can run it against a real `QueryClient`.
 *
 * Every host's attention key is stable — `["herald", "waiting", "attention", serverId]` — and
 * nothing global is embedded in it: a key that changed with the mute flag or with another host's
 * registration would start a fresh query, with no previous data, for every host at once.
 */
import type { QueryClient } from "@tanstack/react-query";

import type { HeraldHosts } from "./hosts";

export const WAITING_ROOT = ["herald", "waiting"] as const;

export function flagsKey(serverId: string) {
  return [...WAITING_ROOT, "flags", serverId] as const;
}

export function workspacesKey(serverId: string) {
  return [...WAITING_ROOT, "workspaces", serverId] as const;
}

export function attentionKey(serverId: string) {
  return [...WAITING_ROOT, "attention", serverId] as const;
}

type RosterClient = Pick<QueryClient, "invalidateQueries" | "cancelQueries">;

interface Binding {
  count: number;
  unsubscribe: () => void;
}

/** One roster subscription per (client, registry), shared by every mounted consumer. */
const bindings = new WeakMap<object, WeakMap<object, Binding>>();

/**
 * Re-asks one host's Herald when its instance registers or leaves: a late host gets its summaries
 * at once, and an unloaded one's old entries are replaced by "no Herald there" instead of lingering.
 * Touches no other host's query. When the instance does not know its host yet, every host's
 * attention is re-asked. Mute is not a roster change and never gets here.
 *
 * The affected query is cancelled first. A first request still in flight has no data to protect and
 * is the old instance's: `invalidateQueries` alone would join it, so its late answer (or failure)
 * would stand in for the replacement. Cancelling reverts the query to what it held before the
 * request — established data stays, a first load returns to pending — and the refetch that follows
 * is a new request; the retired one can no longer write to the cache.
 *
 * Bound once per `QueryClient` and registry, however many consumers (sidebar, screen) mount: each
 * extra subscription would cancel and restart the same refetch on the same event. Reference-counted,
 * so the last consumer to leave releases it.
 */
export function bindRosterInvalidation(
  queryClient: RosterClient,
  hosts: Pick<HeraldHosts, "subscribeRoster">,
): () => void {
  let perClient = bindings.get(queryClient);
  if (perClient === undefined) {
    perClient = new WeakMap<object, Binding>();
    bindings.set(queryClient, perClient);
  }
  let binding = perClient.get(hosts);
  if (binding === undefined) {
    binding = {
      count: 0,
      unsubscribe: hosts.subscribeRoster(function rosterChanged(serverId) {
        const queryKey = serverId === null ? [...WAITING_ROOT, "attention"] : attentionKey(serverId);
        void queryClient
          .cancelQueries({ queryKey })
          .then(function restart() {
            return queryClient.invalidateQueries({ queryKey, refetchType: "active" });
          })
          .catch(function ignore() {
            // A refetch that fails is the query's own state to report.
          });
      }),
    };
    perClient.set(hosts, binding);
  }
  const shared = binding;
  shared.count += 1;
  let released = false;
  return function release() {
    if (released) return;
    released = true;
    shared.count -= 1;
    if (shared.count === 0) {
      shared.unsubscribe();
      perClient.delete(hosts);
    }
  };
}
