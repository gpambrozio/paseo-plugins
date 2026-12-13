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

/**
 * Re-asks one host's Herald when its instance registers or leaves: a late host gets its summaries
 * at once, and an unloaded one's old entries are replaced by "no Herald there" instead of lingering.
 * Invalidating keeps the data on screen while it reloads, and touches no other host's query. When
 * the instance does not know its host yet, every host's attention is re-asked — still without
 * discarding anything. Mute is not a roster change and never gets here.
 */
export function bindRosterInvalidation(
  queryClient: Pick<QueryClient, "invalidateQueries">,
  hosts: Pick<HeraldHosts, "subscribeRoster">,
): () => void {
  return hosts.subscribeRoster(function rosterChanged(serverId) {
    void queryClient.invalidateQueries({
      queryKey: serverId === null ? [...WAITING_ROOT, "attention"] : attentionKey(serverId),
    });
  });
}
