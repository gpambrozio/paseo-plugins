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
import { useEffect, useRef, useSyncExternalStore } from "react";

import { listAttention, type AttentionEntry } from "../shared/herald";
import {
  combineWaiting,
  settle,
  type QueryResultLike,
  fetchAllPages,
  mapSettled,
  remoteHostKeys,
  splitHostKey,
  type HostState,
  type Settled,
  type Waiting,
} from "./aggregate";
import { heraldHosts } from "./hosts";
import { acquireWatch, sharedWatches } from "./watches";
import { attentionKey, bindRosterInvalidation, flagsKey, WAITING_ROOT, workspacesKey } from "./queries";
import type { FlaggedAgent } from "./rows";

export type { Waiting } from "./aggregate";

/** What the lists read. A borrowed host client is a `PaseoApi`, which has no plugin handles. */
type Paseo = Pick<PluginClientContext["paseo"], "agents" | "workspaces">;

/** The host a component is mounted from: `props.host` of a screen, sidebar item or popover. */
export interface CurrentHost {
  id: string;
  label: string;
}

const IDLE_REFRESH_MS = 10_000;
const BUSY_REFRESH_MS = 2_500;
const WORKSPACE_REFRESH_MS = 30_000;
const NUDGE_DEBOUNCE_MS = 400;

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
/** What the flags query holds: the agents, and whether paging stopped short of the listing's end. */
interface FlagList {
  agents: FlaggedAgent[];
  truncated: boolean;
}

interface Target {
  serverId: string;
  label: string;
  /** The client for this host, asked for afresh on every call; throws when it is not online. */
  api: () => Paseo;
  /** Herald's entries there, or null when no Herald is known to run there. */
  attention: () => Promise<AttentionEntry[] | null>;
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
  // Redraws when a host's Herald registers or leaves (its speaker, its "no Herald" copy), and
  // re-asks just that host's Herald. Mute is not part of this: it is a separate store.
  useSyncExternalStore(heraldHosts.subscribeRoster, heraldHosts.rosterVersion, heraldHosts.rosterVersion);
  useEffect(() => bindRosterInvalidation(queryClient, heraldHosts), [queryClient]);
  // One online roster for every host, the mounted one included: Paseo keeps an installation
  // across an ordinary socket drop, so the mounted host is left out while it is not online just
  // as a remote one is. Without a roster (an app without `useHosts`), the mounted host is all there is.
  const rosterKnown = connected.length > 0;
  const mountedOnline = !rosterKnown || connected.some((one) => one.serverId === host.id && one.status === "online");
  const remotes = CAN_BORROW_HOSTS ? remoteHostKeys(connected, host.id).map(splitHostKey) : [];
  const targets: Target[] = [
    ...(mountedOnline
      ? [
          {
            serverId: host.id,
            label: host.label,
            api: () => paseo,
            // Herald's entries are optional, but a slow answer is still an answer: the SDK's own
            // request deadline ends it, and the per-host queries keep a slow host to itself.
            attention: async function listHere() {
              return (await list({})).entries;
            },
          },
        ]
      : []),
    ...remotes.map(
      (remote): Target => ({
        serverId: remote.serverId,
        label: remote.label,
        api: () => getPaseoClient(remote.serverId),
        attention: async function listThere() {
          const instance = heraldHosts.find(remote.serverId);
          if (instance === null) return null;
          return instance.listAttention();
        },
      }),
    ),
  ];

  const results = useQueries({
    queries: targets.flatMap((target) => [
      {
        queryKey: flagsKey(target.serverId),
        queryFn: async function loadFlags(): Promise<FlagList> {
          const api = target.api();
          const paged = await fetchAllPages(async function page(cursor) {
            return api.agents.list({
              filter: { requiresAttention: true },
              page: { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
            });
          });
          return { agents: toFlagged(paged.items), truncated: paged.truncated };
        },
        refetchInterval: IDLE_REFRESH_MS,
        retry: 1,
      },
      {
        queryKey: workspacesKey(target.serverId),
        queryFn: async function loadWorkspaces(): Promise<{ id: string; title: string }[]> {
          const api = target.api();
          // Titles only name rows, so a cut-short listing keeps the naming fallback.
          const paged = await fetchAllPages(async function page(cursor) {
            return api.workspaces.list({ page: { limit: 200, ...(cursor === undefined ? {} : { cursor }) } });
          });
          return paged.items.map((workspace) => ({ id: workspace.id, title: workspace.title ?? workspace.name }));
        },
        refetchInterval: WORKSPACE_REFRESH_MS,
        retry: 1,
      },
      {
        queryKey: attentionKey(target.serverId),
        queryFn: target.attention,
        refetchInterval: (query: { state: { data: AttentionEntry[] | null | undefined } }) =>
          query.state.data?.some((entry) => entry.summary.status === "pending") ? BUSY_REFRESH_MS : IDLE_REFRESH_MS,
        retry: false,
      },
    ]),
  });

  const states: HostState[] = targets.map((target, index) => {
    const flagList = settle(results[index * 3] as QueryResultLike<FlagList>);
    return {
      serverId: target.serverId,
      label: target.label,
      flags: mapSettled(flagList, (list) => list.agents),
      flagsTruncated: flagList.status === "success" && flagList.data.truncated,
      workspaces: settle(results[index * 3 + 1] as QueryResultLike<{ id: string; title: string }[]>),
      attention: settle(results[index * 3 + 2] as QueryResultLike<AttentionEntry[] | null>),
      offline: false,
    };
  });
  // A host the roster lists but that is not online is reported, not silently dropped, so an empty
  // list is never called definitive while one of the app's hosts could not be asked.
  if (rosterKnown) {
    connected
      .filter((one) => one.status !== "online" && (CAN_BORROW_HOSTS || one.serverId === host.id))
      .forEach((one) => {
        states.push({
          serverId: one.serverId,
          label: one.label,
          flags: { status: "pending" },
          workspaces: { status: "pending" },
          attention: { status: "pending" },
          offline: true,
        });
      });
  }
  const { waiting, error } = combineWaiting(states);
  return {
    data: waiting ?? undefined,
    error: error === null ? null : new Error(error),
    refetch: () => void queryClient.invalidateQueries({ queryKey: WAITING_ROOT }),
  };
}

/**
 * Loads a host's list again within a moment of Paseo reporting any agent change on it, so a new
 * arrival does not wait for the poll. One agents observation per online host — see
 * `client/agents.ts` and `client/watches.ts` — shared by every mounted consumer (the sidebar row
 * and the screen) and reconciled by server id, so one host connecting or dropping opens or closes
 * only that host's observation and leaves the healthy hosts' alone.
 *
 * Kept apart from `useWaiting` so the popover, which lives only while it is
 * open under a row that already listens, does not open a second one.
 */

export function useWaitingNudges(host: CurrentHost): void {
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const connected = useConnectedHosts();
  const rosterKnown = connected.length > 0;
  const mountedOnline = !rosterKnown || connected.some((one) => one.serverId === host.id && one.status === "online");
  const remoteKey = (CAN_BORROW_HOSTS ? remoteHostKeys(connected, host.id) : []).join("\u0001");
  const hostId = host.id;
  // The watches this consumer holds, by server id, kept across renders so a change in the set of
  // hosts releases only the hosts that left and acquires only the ones that arrived.
  const held = useRef(new Map<string, () => void>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    function nudge(serverId: string): void {
      const pending = timers.current.get(serverId);
      if (pending !== undefined) clearTimeout(pending);
      timers.current.set(
        serverId,
        setTimeout(() => {
          timers.current.delete(serverId);
          // `cancelRefetch: false` joins a load already in flight — the screen
          // and the sidebar row both listen — rather than restarting it.
          void queryClient.invalidateQueries({ queryKey: flagsKey(serverId) }, { cancelRefetch: false });
          void queryClient.invalidateQueries({ queryKey: attentionKey(serverId) }, { cancelRefetch: false });
        }, NUDGE_DEBOUNCE_MS),
      );
    }
    const remoteIds = (remoteKey === "" ? [] : remoteKey.split("\u0001")).map((key) => splitHostKey(key).serverId);
    const wanted = new Set([...(mountedOnline ? [hostId] : []), ...remoteIds]);
    [...held.current.entries()].forEach(([serverId, release]) => {
      if (!wanted.has(serverId)) {
        release();
        held.current.delete(serverId);
      }
    });
    [...wanted].forEach((serverId) => {
      if (held.current.has(serverId)) return;
      const source = serverId === hostId ? paseo : () => getPaseoClient(serverId);
      held.current.set(serverId, acquireWatch(sharedWatches, serverId, source, () => nudge(serverId)));
    });
  }, [paseo, queryClient, hostId, remoteKey, mountedOnline]);
  useEffect(() => {
    const watches = held.current;
    const pendingTimers = timers.current;
    return () => {
      pendingTimers.forEach((timer) => clearTimeout(timer));
      pendingTimers.clear();
      watches.forEach((release) => release());
      watches.clear();
    };
  }, []);
}
