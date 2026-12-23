/**
 * In-window text find for the Herald screen: collects the visible text fields
 * of every card in visual order, finds every case-insensitive match, splits
 * strings into highlightable segments, and classifies find keyboard shortcuts.
 *
 * Pure — no React, no DOM — so the whole search and navigation model is tested
 * directly under Vitest. No `for…of` closures anywhere here (Hermes eval rule).
 */
import { lookOf, rowKey, rowSubtitle, rowTitle, type Row } from "./rows";

export type FindField =
  | "reason"
  | "title"
  | "host"
  | "subtitle"
  | "headline"
  | "detail"
  | "summary"
  | "summaryError";

export const FIND_FIELDS: readonly FindField[] = [
  "reason",
  "title",
  "host",
  "subtitle",
  "headline",
  "detail",
  "summary",
  "summaryError",
];

export interface CardTexts {
  reason: string;
  title: string;
  host: string | null;
  subtitle: string | null;
  headline: string;
  detail: string | null;
  summary: string | null;
  summaryError: string | null;
}

export interface FindMatch {
  /** Global 0-based index across the entire screen, in visual order. */
  index: number;
  /** Stable per-(host, agent) row key from `rowKey(row.serverId, row.agentId)`. */
  rowKey: string;
  serverId: string;
  agentId: string;
  field: FindField;
  /** Inclusive 0-based UTF-16 offset into the field's text. */
  start: number;
  /** Exclusive 0-based UTF-16 offset into the field's text. */
  end: number;
}

export interface FindMatchRef {
  rowKey: string;
  field: FindField;
  start: number;
  end: number;
}

export interface FindIndex {
  query: string;
  matches: readonly FindMatch[];
  /** Matches grouped by `findFieldKey(rowKey, field)` in ascending offset order. */
  byField: ReadonlyMap<string, readonly FindMatch[]>;
}

export interface TextSegment {
  text: string;
  /** Global match index when this segment is a match, otherwise `null`. */
  matchIndex: number | null;
}

export interface FindKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export type FindShortcutAction = "open" | "close" | "next" | "previous";

export function findFieldKey(key: string, field: FindField): string {
  return `${key}\u0000${field}`;
}

/** Stable identity of a match independent of its global index across refreshes. */
export function matchRefOf(match: FindMatch): FindMatchRef {
  return {
    rowKey: match.rowKey,
    field: match.field,
    start: match.start,
    end: match.end,
  };
}

/** Why a row has no summary: Herald's state on its host decides what is worth saying. */
export function noSummaryText(row: Row): string {
  switch (row.herald) {
    case "loading":
      return "Loading the summary…";
    case "unavailable":
      return `No summary: Herald on ${row.hostLabel} did not answer.`;
    case "absent":
      return `No summary: Herald is not running on ${row.hostLabel}, or is an older version without cross-host summaries.`;
    case "ok":
      return "No summary: this happened before Herald was watching this agent.";
  }
}

/**
 * Every searchable text slot rendered on a card, computed once so the card
 * renderer and the find index can never disagree on what text is visible.
 */
export function cardTexts(
  row: Row,
  workspaceNames: Record<string, string>,
  showHost = false,
): CardTexts {
  const look = lookOf(row.reason);
  const title = rowTitle(row, workspaceNames);
  const host = showHost ? row.hostLabel : null;
  const subtitle = rowSubtitle(row);
  const entry = row.entry;

  if (entry === null) {
    return {
      reason: look.label,
      title,
      host,
      subtitle,
      headline: look.label === "Needs you" ? "Waiting for you." : `${look.label}.`,
      detail: noSummaryText(row),
      summary: null,
      summaryError: null,
    };
  }

  let summary: string | null = null;
  let summaryError: string | null = null;
  if (entry.summary.status === "pending") {
    summary = "Writing the summary…";
  } else if (entry.summary.status === "ready") {
    summary = entry.summary.text;
  } else if (entry.summary.status === "failed") {
    summary = entry.summary.fallback;
    summaryError = `Summary failed: ${entry.summary.error}`;
  } else {
    summary = "Not announced: this kind of event is switched off in settings.";
  }

  return {
    reason: look.label,
    title,
    host,
    subtitle,
    headline: entry.headline,
    detail: entry.detail,
    summary,
    summaryError,
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Finds all non-overlapping, case-insensitive occurrences of `query` across all
 * visible card fields in top-to-bottom order. Blank queries produce an empty
 * index so whitespace alone never highlights every space on screen.
 */
export function buildFindIndex(
  rows: readonly Row[],
  workspaceNames: Record<string, string>,
  query: string,
  options: { showHosts?: boolean } = {},
): FindIndex {
  const byField = new Map<string, FindMatch[]>();
  if (query.trim() === "") {
    return { query, matches: [], byField };
  }

  const showHosts = options.showHosts ?? false;
  const pattern = new RegExp(escapeRegExp(query), "gi");
  const matches: FindMatch[] = [];

  rows.forEach((row) => {
    const key = rowKey(row.serverId, row.agentId);
    const texts = cardTexts(row, workspaceNames, showHosts);
    FIND_FIELDS.forEach((field) => {
      const value = texts[field];
      if (value === null || value === "") return;
      pattern.lastIndex = 0;
      const fieldMatches: FindMatch[] = [];
      let hit = pattern.exec(value);
      while (hit !== null) {
        if (hit[0].length === 0) break;
        const match: FindMatch = {
          index: matches.length,
          rowKey: key,
          serverId: row.serverId,
          agentId: row.agentId,
          field,
          start: hit.index,
          end: hit.index + hit[0].length,
        };
        matches.push(match);
        fieldMatches.push(match);
        hit = pattern.exec(value);
      }
      if (fieldMatches.length > 0) {
        byField.set(findFieldKey(key, field), fieldMatches);
      }
    });
  });

  return { query, matches, byField };
}

/** Splits `text` into alternating plain and matched runs for inline highlighting. */
export function segmentText(
  text: string,
  matches: readonly FindMatch[] | undefined,
): TextSegment[] {
  if (matches === undefined || matches.length === 0) {
    return [{ text, matchIndex: null }];
  }

  const segments: TextSegment[] = [];
  let cursor = 0;
  matches.forEach((match) => {
    if (match.start < cursor || match.end > text.length || match.start >= match.end) return;
    if (match.start > cursor) {
      segments.push({ text: text.slice(cursor, match.start), matchIndex: null });
    }
    segments.push({ text: text.slice(match.start, match.end), matchIndex: match.index });
    cursor = match.end;
  });
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), matchIndex: null });
  }
  return segments;
}

/** Keeps the active match index within `[0, total - 1]`, or `0` when empty. */
export function clampMatchIndex(current: number, total: number): number {
  if (total <= 0) return 0;
  if (current < 0) return 0;
  if (current >= total) return total - 1;
  return current;
}

/**
 * Keeps the previously selected match when a refresh inserts or removes other
 * matches around it, falling back to a clamped index if that match disappeared.
 */
export function preserveMatchIndex(
  matches: readonly FindMatch[],
  selected: FindMatchRef | null,
  fallbackIndex: number,
): number {
  if (matches.length === 0) return 0;
  if (selected !== null) {
    const kept = matches.findIndex(
      (match) =>
        match.rowKey === selected.rowKey &&
        match.field === selected.field &&
        match.start === selected.start &&
        match.end === selected.end,
    );
    if (kept !== -1) return kept;
  }
  return clampMatchIndex(fallbackIndex, matches.length);
}

/** Moves to the next (`1`) or previous (`-1`) match, wrapping around both ends. */
export function stepMatchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return 0;
  const base = clampMatchIndex(current, total);
  return (base + delta + total) % total;
}

/** Compact status label shown inside the find box. */
export function formatMatchStatus(query: string, activeIndex: number, total: number): string {
  if (query.trim() === "") return "";
  if (total <= 0) return "No matches";
  return `${clampMatchIndex(activeIndex, total) + 1} of ${total}`;
}

/**
 * Classifies a keyboard event for the Herald screen's find shortcut handler.
 *
 * - Cmd+F (macOS) or Ctrl+F (non-macOS) always opens or refocuses find.
 * - While find is open: Escape closes it; Cmd/Ctrl+G, Shift+Cmd/Ctrl+G, F3,
 *   and Shift+F3 step through matches.
 */
export function classifyFindShortcut(
  event: FindKeyEvent,
  isMac: boolean,
  isFindOpen: boolean,
): FindShortcutAction | null {
  if (event.defaultPrevented === true || event.isComposing === true || event.keyCode === 229) {
    return null;
  }
  const key = event.key.toLowerCase();
  const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;

  if (primary && !event.shiftKey && !event.altKey && key === "f") {
    return "open";
  }
  if (!isFindOpen) return null;

  if (key === "escape" && !event.metaKey && !event.ctrlKey && !event.altKey) {
    return "close";
  }
  if (primary && !event.altKey && key === "g") {
    return event.shiftKey ? "previous" : "next";
  }
  if (key === "f3" && !event.metaKey && !event.ctrlKey && !event.altKey) {
    return event.shiftKey ? "previous" : "next";
  }
  return null;
}
