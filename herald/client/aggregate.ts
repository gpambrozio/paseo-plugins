/**
 * The waiting list across hosts, with the I/O left out. Pure: `client/waiting.ts` runs one set of
 * queries per connected host — Paseo's flags, workspace titles and Herald's entries, each on its
 * own — and this folds whatever has settled so far into the list, so everything that can go wrong
 * between hosts is testable without a daemon.
 *
 * The queries are independent on purpose. A host that is slow, or whose optional Herald call
 * stalls, shows up later and never holds back another host's rows, nor its own: the flags list as
 * soon as Paseo answers, and the summaries join in when theirs arrive.
 *
 * Async **function expressions**, never async arrows, and no closure in a `for…of` body — see
 * `client/waiting.ts` for why.
 */
import type { AttentionEntry } from "../shared/herald";
import { joinRows, sortRows, workspaceKey, type FlaggedAgent, type HeraldState, type Row } from "./rows";

/** One query's outcome, as `useQueries` reports it, without the library. */
export type Settled<T> =
  | { status: "pending" }
  | { status: "error"; message: string }
  /**
   * `stale` is set when the latest refresh failed and `data` is the last good answer: still worth
   * showing, never to be mistaken for current.
   */
  | { status: "success"; data: T; stale?: string };

/** Everything known about one host so far. */
export interface HostState {
  serverId: string;
  label: string;
  /** Paseo's agents flagged as needing attention. */
  flags: Settled<FlaggedAgent[]>;
  /** The flags listing stopped with more still advertised, so `flags` may miss some agents. */
  flagsTruncated?: boolean;
  /** Workspace id and the title it is currently shown under. Names only: a failure drops nothing. */
  workspaces: Settled<{ id: string; title: string }[]>;
  /** Herald's entries; `null` data means no Herald is known to run there. */
  attention: Settled<AttentionEntry[] | null>;
}

export interface HostFailure {
  serverId: string;
  label: string;
  message: string;
  /** Which read fell short: Paseo's agent list, Herald's entries, or an agent list cut short of its end. */
  kind: "agents" | "herald" | "truncated";
}

export interface Waiting {
  rows: Row[];
  /** `workspaceKey(serverId, workspaceId)` to the workspace's current title, for naming rows. */
  workspaceNames: Record<string, string>;
  /** Hosts whose agent list could not be read; the rest are still listed. */
  failures: HostFailure[];
  /** How many hosts were asked. Above one, rows say which host they belong to. */
  hostCount: number;
  /**
   * The hosts whose own answers are complete: Paseo's agent list answered cleanly and to its end,
   * and Herald's entries answered (or no Herald runs there). Only such a host can say that one of
   * its agents is no longer waiting.
   */
  completeHosts: string[];
  /** Some host has not yet answered with its agent list or Herald's entries, so more rows may arrive. */
  loading: boolean;
  /**
   * Whether an empty list means nothing is waiting: every host has answered both reads, and none
   * of them failed or is showing an old answer. False while loading and after a partial failure.
   */
  definitive: boolean;
}

function heraldStateOf(attention: Settled<AttentionEntry[] | null>): HeraldState {
  switch (attention.status) {
    case "pending":
      return "loading";
    case "error":
      return "unavailable";
    case "success":
      return attention.data === null ? "absent" : "ok";
  }
}

/**
 * Folds what has settled into the list. Each host's two row sources — Paseo's flags and Herald's
 * entries — are used as they arrive, each joined against an empty counterpart when the other has not
 * answered or failed, so a Herald card surfaces without waiting for a slow or failing flags list.
 *
 * `waiting` is null until some host has produced rows or an answer, and `error` is set — instead —
 * only when every host's agent list failed and no Herald entries came from anywhere, so a lone host
 * shows the error it always did. A refresh that failed after a good answer keeps that answer's rows
 * but is listed in `failures`, never shown as current.
 */
/**
 * The fields of a query's result that `settle` reads.
 */
export interface QueryResultLike<T> {
  data: T | undefined;
  status: "pending" | "error" | "success";
  error: unknown;
}

/** What a query has so far. */
export function settle<T>(result: QueryResultLike<T>): Settled<T> {
  const message = result.error instanceof Error ? result.error.message : String(result.error);
  // A refresh that failed after a good answer keeps the answer, marked stale: it must not pass for
  // current, so the failure travels with it.
  if (result.data !== undefined) {
    return result.status === "error" ? { status: "success", data: result.data, stale: message } : { status: "success", data: result.data };
  }
  if (result.status === "error") return { status: "error", message };
  return { status: "pending" };
}

/** The same outcome with its data converted; pending and error pass through. */
export function mapSettled<T, U>(settled: Settled<T>, convert: (data: T) => U): Settled<U> {
  if (settled.status !== "success") return settled;
  return settled.stale === undefined
    ? { status: "success", data: convert(settled.data) }
    : { status: "success", data: convert(settled.data), stale: settled.stale };
}

export function combineWaiting(hosts: HostState[]): { waiting: Waiting | null; error: string | null } {
  const failures: HostFailure[] = [];
  const rows: Row[] = [];
  const workspaceNames: Record<string, string> = {};
  let anyUsable = false;
  let loading = false;
  let attentionIncomplete = false;
  let attentionPending = false;
  const completeHosts: string[] = [];
  hosts.forEach((host) => {
    const identity = { serverId: host.serverId, label: host.label };
    const flagsClean =
      host.flags.status === "success" && host.flags.stale === undefined && host.flagsTruncated !== true;
    const attentionClean =
      host.attention.status === "success" && host.attention.stale === undefined;
    if (flagsClean && attentionClean) completeHosts.push(host.serverId);
    const flagsData = host.flags.status === "success" ? host.flags.data : null;
    const attentionData = host.attention.status === "success" ? host.attention.data : null;
    if (host.flags.status === "pending") loading = true;
    if (host.flags.status === "error") failures.push({ ...identity, message: host.flags.message, kind: "agents" });
    if (host.flags.status === "success" && host.flags.stale !== undefined) {
      failures.push({ ...identity, message: `${host.flags.stale} (showing the last list)`, kind: "agents" });
    }
    if (host.flags.status === "success" && host.flagsTruncated === true) {
      failures.push({ ...identity, message: "more agents are flagged than could be listed", kind: "truncated" });
    }
    if (host.attention.status === "pending") {
      loading = true;
      attentionPending = true;
    } else if (host.attention.status === "error") {
      attentionIncomplete = true;
      failures.push({ ...identity, message: host.attention.message, kind: "herald" });
    } else if (host.attention.stale !== undefined) {
      attentionIncomplete = true;
      failures.push({ ...identity, message: `${host.attention.stale} (showing the last summaries)`, kind: "herald" });
    }
    const herald = host.attention.status === "success" && host.attention.stale !== undefined ? "unavailable" : heraldStateOf(host.attention);
    if (flagsData !== null || attentionData !== null) {
      anyUsable = true;
      rows.push(...joinRows(attentionData ?? [], flagsData ?? [], { ...identity, herald }));
    }
    if (host.workspaces.status === "success") {
      host.workspaces.data.forEach((workspace) => {
        workspaceNames[workspaceKey(host.serverId, workspace.id)] = workspace.title;
      });
    }
  });
  const agentFailures = failures.filter((failure) => failure.kind === "agents");
  const allFailed =
    hosts.length > 0 && hosts.every((host) => host.flags.status === "error") && !anyUsable && !attentionPending;
  if (allFailed) {
    return {
      waiting: null,
      error:
        agentFailures.length === 1
          ? (agentFailures[0]?.message ?? "Could not load")
          : agentFailures.map((failure) => `${failure.label}: ${failure.message}`).join("; "),
    };
  }
  // Nothing to show and nothing to report yet: still waiting on the first answers.
  if (!anyUsable && failures.length === 0) return { waiting: null, error: null };
  return {
    waiting: {
      rows: sortRows(rows),
      workspaceNames,
      failures,
      hostCount: hosts.length,
      completeHosts,
      loading,
      definitive: !loading && failures.length === 0 && !attentionIncomplete,
    },
    error: null,
  };
}

/** One page of a Paseo directory listing, as far as paging needs it. */
export interface Page<T> {
  entries: T[];
  pageInfo: { hasMore: boolean; nextCursor: string | null };
}

/** A ceiling, so a daemon that never stops saying "more" cannot loop the poll forever. */
export const MAX_PAGES = 10;

/** What paging collected, and whether it reached the listing's end. */
export interface Paged<T> {
  items: T[];
  /** Paging stopped — at the cap, on a missing cursor or on a repeated one — with more still advertised. */
  truncated: boolean;
}

/** Every page of a listing, following the cursor, up to `maxPages`. */
export async function fetchAllPages<T>(
  listPage: (cursor: string | undefined) => Promise<Page<T>>,
  maxPages: number = MAX_PAGES,
): Promise<Paged<T>> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let truncated = false;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await listPage(cursor);
    items.push(...result.entries);
    const next = result.pageInfo.nextCursor;
    if (!result.pageInfo.hasMore) {
      truncated = false;
      break;
    }
    // More is advertised. A missing cursor, or one already used (a daemon that repeats it would be
    // asked for the same page until the cap), means the rest cannot be reached.
    if (next === null || seen.has(next)) {
      truncated = true;
      break;
    }
    seen.add(next);
    cursor = next;
    truncated = true;
  }
  return { items, truncated };
}

/** The fields of `PluginHostSummary` this reads, so the SDK is not imported here. */
export interface HostSummary {
  readonly serverId: string;
  readonly label: string;
  readonly status: string;
}

/**
 * The other online hosts, in a stable order, as `serverId\u0000label` strings. Strings, not
 * objects, so they can sit in an effect's or a query's dependencies without changing every render.
 */
export function remoteHostKeys(hosts: readonly HostSummary[], currentId: string): string[] {
  return hosts
    .filter((host) => host.serverId !== currentId && host.status === "online")
    .map((host) => `${host.serverId}\u0000${host.label}`)
    .sort();
}

/**
 * Whether the mounted host is read: always when the app lists no roster, otherwise only while the
 * roster has it online — the same rule `remoteHostKeys` applies to the other hosts. A host the
 * roster lists as offline is skipped, never counted and never reported.
 */
export function mountedHostRead(hosts: readonly HostSummary[], currentId: string): boolean {
  return hosts.length === 0 || hosts.some((host) => host.serverId === currentId && host.status === "online");
}

export function splitHostKey(key: string): { serverId: string; label: string } {
  const at = key.indexOf("\u0000");
  return { serverId: key.slice(0, at), label: key.slice(at + 1) };
}
