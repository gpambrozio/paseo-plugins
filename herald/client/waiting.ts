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
 * One set of queries per host — flags, workspace titles, Herald's entries — each polled and
 * failing on its own, so a slow host or a stalled optional call delays only itself: the flags list
 * the moment Paseo answers, the summaries join in when theirs arrive (`client/aggregate.ts`).
 *
 * Async **function expressions**, never async arrows, and no closure in a
 * `for…of` body: the app `eval`s the client bundle, and Hermes's eval compiler
 * on iOS and Android gets both wrong.
 */
import * as pluginClient from "@getpaseo/plugin/client";
import {
  getPaseoClient,
  usePaseo,
  useRpc,
  type PluginClientContext,
  type PluginHostSummary,
} from "@getpaseo/plugin/client";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";

import { listAttention, type AttentionEntry } from "../shared/herald";
import {
  combineWaiting,
  fetchAllPages,
  remoteHostKeys,
  splitHostKey,
  withTimeout,
  type HostState,
  type Settled,
  type Waiting,
} from "./aggregate";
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

const WAITING_ROOT = ["herald", "waiting"] as const;

const IDLE_REFRESH_MS = 10_000;
const BUSY_REFRESH_MS = 2_500;
const WORKSPACE_REFRESH_MS = 30_000;
const NUDGE_DEBOUNCE_MS = 400;
/** Herald's entries are optional, so a host that does not answer them promptly lists without. */
const ATTENTION_TIMEOUT_MS = 8_000;

const EMPTY_HOSTS: readonly PluginHostSummary[] = [];

function noHosts(): readonly PluginHostSummary[] {
  return EMPTY_HOSTS;
}

/**
 * The app's connected hosts, resolved once when the bundle loads: `useHosts` where the app injects
 * it, a constant none where it does not. What the app injects is fixed for one evaluation of the
 * bundle, so this is the same hook on every render and is called unconditionally.
 */
const useConnectedHosts: () => readonly PluginHostSummary[] =
  typeof pluginClient.useHosts === "function" ? pluginClient.useHosts : noHosts;

/** Whether the app can hand out another host's client at all. */
const CAN_BORROW_HOSTS = typeof pluginClient.getPaseoClient === "function";

function toFlagged(entries: { agent: FlaggedSnapshot }[]): FlaggedAgent[] {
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

type FlaggedSnapshot = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];

/** One host as the queries see it. */
interface Target {
  serverId: string;
  label: string;
  /** The client for this host, asked for afresh on every call; throws when it is not online. */
  api: () => Paseo;
  /** Herald's entries there, or null when no Herald is known to run there. */
  attention: () => Promise<AttentionEntry[] | null>;
}

interface QueryResultLike<T> {
  data: T | undefined;
  status: "pending" | "error" | "success";
  error: unknown;
}

/** What a query has so far. Data from an earlier success outlives a later failed refresh. */
function settle<T>(result: QueryResultLike<T>): Settled<T> {
  if (result.data !== undefined) return { status: "success", data: result.data };
  if (result.status === "error") {
    return { status: "error", message: result.error instanceof Error ? result.error.message : String(result.error) };
  }
  return { status: "pending" };
}

export interface WaitingState {
  /** Undefined until some host has answered. */
  data: Waiting | undefined;
  /** Set only when every host failed. */
  error: Error | null;
  refetch: () => void;
}

/**
 * Paseo's attention flag decides who is listed — it is what the sidebar
 * badges already follow — and Herald's entries explain why, in a sentence.
 * Polled, and quickened while a summary is being written.
 *
 * Every online host is read, the mounted one through the hooks and the rest through
 * `getPaseoClient`. A host that cannot be read is reported in `failures` and the others still list.
 */
export function useWaiting(host: CurrentHost): WaitingState {
  const paseo = usePaseo();
  const list = useRpc(listAttention);
  const queryClient = useQueryClient();
  const connected = useConnectedHosts();
  // Rereads Herald's entries when a host's Herald registers or leaves.
  const roster = useSyncExternalStore(heraldHosts.subscribe, heraldHosts.version, heraldHosts.version);
  // The app's own word for which host this bundle serves, for `client/hosts.ts`.
  useEffect(() => {
    noteServerId(host.id);
  }, [host.id]);

  const remotes = CAN_BORROW_HOSTS ? remoteHostKeys(connected, host.id).map(splitHostKey) : [];
  const targets: Target[] = [
    {
      serverId: host.id,
      label: host.label,
      api: () => paseo,
      attention: async function listHere() {
        return (await withTimeout(list({}), ATTENTION_TIMEOUT_MS, "Herald")).entries;
      },
    },
    ...remotes.map(
      (remote): Target => ({
        serverId: remote.serverId,
        label: remote.label,
        api: () => getPaseoClient(remote.serverId),
        attention: async function listThere() {
          const instance = heraldHosts.find(remote.serverId);
          if (instance === null) return null;
          return withTimeout(instance.listAttention(), ATTENTION_TIMEOUT_MS, "Herald");
        },
      }),
    ),
  ];

  const results = useQueries({
    queries: targets.flatMap((target) => [
      {
        queryKey: [...WAITING_ROOT, "flags", target.serverId],
        queryFn: async function loadFlags(): Promise<FlaggedAgent[]> {
          const api = target.api();
          const entries = await fetchAllPages(async function page(cursor) {
            return api.agents.list({
              filter: { requiresAttention: true },
              page: { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
            });
          });
          return toFlagged(entries);
        },
        refetchInterval: IDLE_REFRESH_MS,
        retry: 1,
      },
      {
        queryKey: [...WAITING_ROOT, "workspaces", target.serverId],
        queryFn: async function loadWorkspaces(): Promise<{ id: string; title: string }[]> {
          const api = target.api();
          const entries = await fetchAllPages(async function page(cursor) {
            return api.workspaces.list({ page: { limit: 200, ...(cursor === undefined ? {} : { cursor }) } });
          });
          return entries.map((workspace) => ({ id: workspace.id, title: workspace.title ?? workspace.name }));
        },
        refetchInterval: WORKSPACE_REFRESH_MS,
        retry: 1,
      },
      {
        queryKey: [...WAITING_ROOT, "attention", target.serverId, roster],
        queryFn: target.attention,
        // Keeps the entries on screen while a roster change reloads them.
        placeholderData: (previous: AttentionEntry[] | null | undefined) => previous,
        refetchInterval: (query: { state: { data: AttentionEntry[] | null | undefined } }) =>
          query.state.data?.some((entry) => entry.summary.status === "pending") ? BUSY_REFRESH_MS : IDLE_REFRESH_MS,
        retry: false,
      },
    ]),
  });

  const states: HostState[] = targets.map((target, index) => ({
    serverId: target.serverId,
    label: target.label,
    flags: settle(results[index * 3] as QueryResultLike<FlaggedAgent[]>),
    workspaces: settle(results[index * 3 + 1] as QueryResultLike<{ id: string; title: string }[]>),
    attention: settle(results[index * 3 + 2] as QueryResultLike<AttentionEntry[] | null>),
  }));
  const { waiting, error } = combineWaiting(states);
  return {
    data: waiting ?? undefined,
    error: error === null ? null : new Error(error),
    refetch: () => void queryClient.invalidateQueries({ queryKey: WAITING_ROOT }),
  };
}

/**
 * Loads a host's list again within a moment of Paseo reporting any agent change on it, so a new
 * arrival does not wait for the poll. Opens an agents observation per online host — see
 * `client/agents.ts` — and releases them all on unmount, and again whenever the set of hosts
 * changes. A host's change refreshes that host's queries only.
 *
 * Kept apart from `useWaiting` so the popover, which lives only while it is
 * open under a row that already listens, does not open a second one.
 */
export function useWaitingNudges(host: CurrentHost): void {
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const connected = useConnectedHosts();
  const remoteKey = (CAN_BORROW_HOSTS ? remoteHostKeys(connected, host.id) : []).join("\u0001");
  const hostId = host.id;
  useEffect(() => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    function nudge(serverId: string): void {
      const pending = timers.get(serverId);
      if (pending !== undefined) clearTimeout(pending);
      timers.set(
        serverId,
        setTimeout(() => {
          timers.delete(serverId);
          // `cancelRefetch: false` joins a load already in flight — the screen
          // and the sidebar row both listen — rather than restarting it.
          void queryClient.invalidateQueries({ queryKey: [...WAITING_ROOT, "flags", serverId] }, { cancelRefetch: false });
          void queryClient.invalidateQueries({ queryKey: [...WAITING_ROOT, "attention", serverId] }, { cancelRefetch: false });
        }, NUDGE_DEBOUNCE_MS),
      );
    }
    const remoteIds = (remoteKey === "" ? [] : remoteKey.split("\u0001")).map((key) => splitHostKey(key).serverId);
    const unwatchers = [
      watchAgents(paseo, () => nudge(hostId)),
      ...remoteIds.map((serverId) => watchAgents(() => getPaseoClient(serverId), () => nudge(serverId))),
    ];
    return () => {
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
      unwatchers.forEach((unwatch) => unwatch());
    };
  }, [paseo, queryClient, hostId, remoteKey]);
}
