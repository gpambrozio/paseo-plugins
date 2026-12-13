/**
 * The waiting list, loaded once for everything that draws it: the screen, the
 * sidebar row's badge and the row's popover. One query key, so with the
 * screen open beside the sidebar they poll once between them.
 *
 * It spans every connected host. A component sees one host through `usePaseo`/`useRpc` — the one
 * the app is showing — so the others are read through `getPaseoClient(serverId)` for Paseo's own
 * lists and through the Herald instance each host's bundle registered (`client/hosts.ts`) for
 * Herald's entries. Without `useHosts`/`getPaseoClient` (an app that predates them) or with one
 * host, that is exactly the single-host list this file always loaded.
 *
 * Async **function expressions**, never async arrows, and no closure in a
 * `for…of` body: the app `eval`s the client bundle, and Hermes's eval compiler
 * on iOS and Android gets both wrong.
 */
import {
  getPaseoClient,
  usePaseo,
  useRpc,
  type PluginClientContext,
  type PluginHostSummary,
} from "@getpaseo/plugin/client";
import * as pluginClient from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { listAttention, type AttentionEntry } from "../shared/herald";
import { loadWaiting, remoteHostKeys, splitHostKey, type HostSource, type Waiting } from "./aggregate";
import { watchAgents } from "./agents";
import { heraldHosts, noteServerId } from "./hosts";
import type { FlaggedAgent } from "./rows";

export type { Waiting } from "./aggregate";

/** What the lists read. A borrowed host client is a `PaseoApi`, which has no plugin handles. */
type Paseo = Pick<PluginClientContext["paseo"], "agents" | "workspaces">;

/** The host a component is mounted from: `props.host` of a screen, sidebar item or popover. */
export interface CurrentHost {
  id: string;
  label: string;
}

const WAITING_QUERY_KEY = ["herald", "waiting"] as const;

const IDLE_REFRESH_MS = 10_000;
const BUSY_REFRESH_MS = 2_500;
const NUDGE_DEBOUNCE_MS = 400;

const NO_HOSTS: readonly PluginHostSummary[] = [];

/**
 * The app's connected hosts, or none where the app has no host API. Whether the hook exists does
 * not change while a bundle runs, so calling it conditionally still calls the same hooks in the
 * same order on every render.
 */
function useConnectedHosts(): readonly PluginHostSummary[] {
  const hook = (pluginClient as { useHosts?: () => readonly PluginHostSummary[] }).useHosts;
  return typeof hook === "function" ? hook() : NO_HOSTS;
}

/** Whether the app can hand out another host's client at all. */
function canBorrowHosts(): boolean {
  return typeof (pluginClient as { getPaseoClient?: unknown }).getPaseoClient === "function";
}

/**
 * The last list loaded for each host set, so a remount — the screen is unmounted whenever the
 * user opens an agent from it — repaints before the first load answers.
 *
 * Workspace names come from the host API, not `useWorkspace`: the SDK's state
 * hooks are for workspace and agent panels and throw in a screen or a sidebar
 * item ("Plugin state hooks must run inside a workspace panel").
 */
const cachedWaiting = new Map<string, Waiting>();

function hasPending(waiting: Waiting | undefined): boolean {
  return waiting?.rows.some((row) => row.entry?.summary.status === "pending") ?? false;
}

function toFlagged(entries: Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"]): FlaggedAgent[] {
  return entries.map((item) => ({
    id: item.agent.id,
    title: item.agent.title ?? null,
    workspaceId: item.agent.workspaceId ?? null,
    cwd: item.agent.cwd,
    status: item.agent.status,
    attentionReason: item.agent.attentionReason ?? null,
    at: item.agent.attentionTimestamp ?? item.agent.updatedAt,
  }));
}

/** Paseo's two lists on one host, through whichever client `api` hands out. */
function paseoSource(
  serverId: string,
  label: string,
  api: () => Paseo,
  attention: (() => Promise<AttentionEntry[]>) | null,
): HostSource {
  return {
    serverId,
    label,
    listAttention: attention,
    listFlagged: async function listFlagged() {
      const flagged = await api().agents.list({ filter: { requiresAttention: true }, page: { limit: 100 } });
      return toFlagged(flagged.entries);
    },
    listWorkspaces: async function listWorkspaces() {
      const workspaces = await api().workspaces.list({ page: { limit: 200 } });
      return workspaces.entries.map((workspace) => ({
        id: workspace.id,
        title: workspace.title ?? workspace.name,
      }));
    },
  };
}

/**
 * Paseo's attention flag decides who is listed — it is what the sidebar
 * badges already follow — and Herald's entries explain why, in a sentence.
 * Polled, and quickened while a summary is being written.
 *
 * Every online host is read, the mounted one through the hooks and the rest through
 * `getPaseoClient`. A host that cannot be read is reported in `failures` and the others still list.
 */
export function useWaiting(host: CurrentHost) {
  const paseo = usePaseo();
  const list = useRpc(listAttention);
  const connected = useConnectedHosts();
  const remotes = canBorrowHosts() ? remoteHostKeys(connected, host.id) : [];
  // The app's own word for which host this bundle serves, for `client/hosts.ts`.
  useEffect(() => {
    noteServerId(host.id);
  }, [host.id]);
  const queryKey = [...WAITING_QUERY_KEY, host.id, ...remotes];
  const cacheKey = queryKey.join("\u0001");
  const cached = cachedWaiting.get(cacheKey);
  return useQuery({
    queryKey,
    queryFn: async function loadWaitingList(): Promise<Waiting> {
      const sources: HostSource[] = [
        paseoSource(
          host.id,
          host.label,
          () => paseo,
          async function listHere() {
            return (await list({})).entries;
          },
        ),
        ...remotes.map((key) => {
          const remote = splitHostKey(key);
          const instance = heraldHosts.find(remote.serverId);
          return paseoSource(
            remote.serverId,
            remote.label,
            () => getPaseoClient(remote.serverId),
            instance === null ? null : () => instance.listAttention(),
          );
        }),
      ];
      const waiting = await loadWaiting(sources);
      cachedWaiting.set(cacheKey, waiting);
      return waiting;
    },
    refetchInterval: (query) => (hasPending(query.state.data) ? BUSY_REFRESH_MS : IDLE_REFRESH_MS),
    ...(cached === undefined ? {} : { placeholderData: cached }),
  });
}

/**
 * Loads the list again within a moment of Paseo reporting any agent change on any online host,
 * so a new arrival does not wait for the poll. Opens an agents observation per host —
 * see `client/agents.ts` — and releases them all on unmount, and again whenever the set of hosts
 * changes.
 *
 * Kept apart from `useWaiting` so the popover, which lives only while it is
 * open under a row that already listens, does not open a second one.
 */
export function useWaitingNudges(host: CurrentHost): void {
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const connected = useConnectedHosts();
  const remotes = canBorrowHosts() ? remoteHostKeys(connected, host.id) : [];
  const remoteKey = remotes.join("\u0001");
  useEffect(() => {
    let debounce: ReturnType<typeof setTimeout> | null = null;
    function nudge(): void {
      if (debounce !== null) clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = null;
        // `cancelRefetch: false` joins a load already in flight — the screen
        // and the sidebar row both listen — rather than restarting it.
        void queryClient.invalidateQueries({ queryKey: WAITING_QUERY_KEY }, { cancelRefetch: false });
      }, NUDGE_DEBOUNCE_MS);
    }
    const unwatchers = [
      watchAgents(paseo, nudge),
      ...(remoteKey === "" ? [] : remoteKey.split("\u0001")).map((key) => {
        const { serverId } = splitHostKey(key);
        return watchAgents(() => getPaseoClient(serverId), nudge);
      }),
    ];
    return () => {
      if (debounce !== null) clearTimeout(debounce);
      unwatchers.forEach((unwatch) => unwatch());
    };
  }, [paseo, queryClient, remoteKey]);
}
