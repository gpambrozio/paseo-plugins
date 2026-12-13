/**
 * The waiting list across hosts, with the I/O handed in. Pure: `client/waiting.ts` builds one
 * `HostSource` per connected host out of the SDK, and this loads them side by side and merges the
 * result, so everything that can go wrong between hosts is testable without a daemon.
 *
 * Async **function expressions**, never async arrows, and no closure in a `for…of` body — see
 * `client/waiting.ts` for why.
 */
import type { AttentionEntry } from "../shared/herald";
import { joinRows, sortRows, workspaceKey, type FlaggedAgent, type Row } from "./rows";

/** One host's data, fetched lazily so a failure on one is a failure of that host alone. */
export interface HostSource {
  serverId: string;
  label: string;
  /** Paseo's agents flagged as needing attention. */
  listFlagged(): Promise<FlaggedAgent[]>;
  /** Workspace id and the title it is currently shown under. */
  listWorkspaces(): Promise<{ id: string; title: string }[]>;
  /** Herald's entries; null when no Herald is known to run there. A rejection means the same. */
  listAttention: (() => Promise<AttentionEntry[]>) | null;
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
  /** Hosts that could not be read this time; the rest are still listed. */
  failures: HostFailure[];
  /** How many hosts were asked. Above one, rows say which host they belong to. */
  hostCount: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface HostResult {
  rows: Row[];
  names: { key: string; title: string }[];
  failure: HostFailure | null;
}

async function loadHost(source: HostSource): Promise<HostResult> {
  const host = { serverId: source.serverId, label: source.label };
  try {
    const attention =
      source.listAttention === null
        ? Promise.resolve<AttentionEntry[] | null>(null)
        : source.listAttention().then(
            (entries): AttentionEntry[] | null => entries,
            (): AttentionEntry[] | null => null,
          );
    const [entries, flagged, workspaces] = await Promise.all([
      attention,
      source.listFlagged(),
      source.listWorkspaces(),
    ]);
    return {
      rows: joinRows(entries ?? [], flagged, { ...host, heraldHost: entries !== null }),
      names: workspaces.map((workspace) => ({
        key: workspaceKey(source.serverId, workspace.id),
        title: workspace.title,
      })),
      failure: null,
    };
  } catch (error) {
    return { rows: [], names: [], failure: { ...host, message: errorMessage(error) } };
  }
}

/**
 * Loads every host and merges. One failing host is reported in `failures` and leaves the others
 * listed; only when every host failed does this reject, so the caller's error banner shows what a
 * single-host panel always showed.
 */
export async function loadWaiting(sources: HostSource[]): Promise<Waiting> {
  const results = await Promise.all(sources.map(loadHost));
  const failures = results.flatMap((result) => (result.failure === null ? [] : [result.failure]));
  if (sources.length > 0 && failures.length === sources.length) {
    throw new Error(
      failures.length === 1
        ? (failures[0]?.message ?? "Could not load")
        : failures.map((failure) => `${failure.label}: ${failure.message}`).join("; "),
    );
  }
  const workspaceNames: Record<string, string> = {};
  results.forEach((result) => {
    result.names.forEach((name) => {
      workspaceNames[name.key] = name.title;
    });
  });
  return {
    rows: sortRows(results.flatMap((result) => result.rows)),
    workspaceNames,
    failures,
    hostCount: sources.length,
  };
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

