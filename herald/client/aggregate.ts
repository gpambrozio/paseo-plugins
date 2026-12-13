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
  | { status: "success"; data: T };

/** Everything known about one host so far. */
export interface HostState {
  serverId: string;
  label: string;
  /** Paseo's agents flagged as needing attention. */
  flags: Settled<FlaggedAgent[]>;
  /** Workspace id and the title it is currently shown under. Names only: a failure drops nothing. */
  workspaces: Settled<{ id: string; title: string }[]>;
  /** Herald's entries; `null` data means no Herald is known to run there. */
  attention: Settled<AttentionEntry[] | null>;
}

export interface HostFailure {
  serverId: string;
  label: string;
  message: string;
}

export interface Waiting {
  rows: Row[];
  /** `workspaceKey(serverId, workspaceId)` to the workspace's current title, for naming rows. */
  workspaceNames: Record<string, string>;
  /** Hosts whose agent list could not be read; the rest are still listed. */
  failures: HostFailure[];
  /** How many hosts were asked. Above one, rows say which host they belong to. */
  hostCount: number;
  /** Some host has not yet answered with its agent list, so more rows may still arrive. */
  loading: boolean;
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
 * Folds what has settled into the list. `waiting` is null until some host has answered, and
 * `error` is set — instead — only when every host failed, so a lone host shows the error it always
 * did and a failing host among several is a `failures` entry that leaves the others listed.
 */
export function combineWaiting(hosts: HostState[]): { waiting: Waiting | null; error: string | null } {
  const failures: HostFailure[] = hosts.flatMap((host) =>
    host.flags.status === "error"
      ? [{ serverId: host.serverId, label: host.label, message: host.flags.message }]
      : [],
  );
  if (hosts.length > 0 && failures.length === hosts.length) {
    return {
      waiting: null,
      error:
        failures.length === 1
          ? (failures[0]?.message ?? "Could not load")
          : failures.map((failure) => `${failure.label}: ${failure.message}`).join("; "),
    };
  }
  if (hosts.every((host) => host.flags.status === "pending")) return { waiting: null, error: null };

  const rows: Row[] = [];
  const workspaceNames: Record<string, string> = {};
  hosts.forEach((host) => {
    if (host.flags.status === "success") {
      const herald = heraldStateOf(host.attention);
      const entries = host.attention.status === "success" ? (host.attention.data ?? []) : [];
      rows.push(...joinRows(entries, host.flags.data, { serverId: host.serverId, label: host.label, herald }));
    }
    if (host.workspaces.status === "success") {
      host.workspaces.data.forEach((workspace) => {
        workspaceNames[workspaceKey(host.serverId, workspace.id)] = workspace.title;
      });
    }
  });
  return {
    waiting: {
      rows: sortRows(rows),
      workspaceNames,
      failures,
      hostCount: hosts.length,
      loading: hosts.some((host) => host.flags.status === "pending"),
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

/** Every page of a listing, following the cursor, up to `maxPages`. */
export async function fetchAllPages<T>(
  listPage: (cursor: string | undefined) => Promise<Page<T>>,
  maxPages: number = MAX_PAGES,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await listPage(cursor);
    all.push(...result.entries);
    if (!result.pageInfo.hasMore || result.pageInfo.nextCursor === null) break;
    cursor = result.pageInfo.nextCursor;
  }
  return all;
}

/** Rejects after `ms` when `promise` has not settled, so an optional call cannot stall its host. */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>(function run(resolve, reject) {
    const timer = setTimeout(function expire() {
      reject(new Error(`${what} timed out`));
    }, ms);
    promise.then(
      function settled(value) {
        clearTimeout(timer);
        resolve(value);
      },
      function failed(error: unknown) {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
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

export function splitHostKey(key: string): { serverId: string; label: string } {
  const at = key.indexOf("\u0000");
  return { serverId: key.slice(0, at), label: key.slice(at + 1) };
}
