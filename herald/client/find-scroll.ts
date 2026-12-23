/**
 * Scroll-target resolution and layout freshness tracking for Herald's find bar.
 *
 * Pure — no React, no DOM — so occurrence measurement, scroll clamping, and
 * stale-layout deferral can be verified directly under Vitest alongside the
 * screen-level tests. No `for…of` closures anywhere here (Hermes eval rule).
 */
import { FIND_FIELDS, type CardTexts, type FindField, type FindMatch } from "./find";

export interface VerticalRect {
  y: number;
  height: number;
}

export interface TextLineLayout {
  text: string;
  y: number;
  height: number;
}

export type FieldGroup = "card" | "top" | "body" | "summary";

export interface RowLayoutSignature {
  rowKey: string;
  key: string;
  fieldKeys: Record<FindField, string>;
}

export interface ActiveScrollTarget {
  match: FindMatch;
  fieldText: string;
  navTick: number;
}

/** Find is open but nothing matches right now — a refresh may bring a match back. */
export interface NoMatchTarget {
  match: null;
  navTick: number;
}

interface GenValue<T> {
  value: T;
  gen: number;
}

interface FieldMeasurement {
  group: FieldGroup;
  rect: GenValue<VerticalRect>;
}

interface CardMeasurements {
  card: GenValue<VerticalRect> | null;
  groups: Partial<Record<Exclude<FieldGroup, "card">, GenValue<number>>>;
  fields: Partial<Record<FindField, FieldMeasurement>>;
  lines: Partial<Record<FindField, GenValue<readonly TextLineLayout[]>>>;
  /** Minimum layout generation required before `card.y` is considered fresh. */
  requiredCardGen: number;
  /** Minimum layout generation required per field before that field's position/lines are fresh. */
  requiredFieldGen: Partial<Record<FindField, number>>;
}

export interface SyncTargetResult {
  /** Scroll immediately to this Y, or `null` when waiting for layout or unchanged. */
  scrollY: number | null;
  /** True when a layout change invalidated cached positions and fresh layout is pending. */
  awaitingLayout: boolean;
}

const DEFAULT_LINE_HEIGHT: Record<FindField, number> = {
  reason: 16,
  title: 20,
  host: 16,
  subtitle: 16,
  headline: 20,
  detail: 18,
  summary: 20,
  summaryError: 16,
};

/**
 * Builds a deterministic per-row signature capturing every input that can alter
 * the row's height or vertical position, plus per-field keys so unchanged fields
 * keep their `onTextLayout` line measurements when another field updates.
 */
export function buildRowLayoutSignature(
  key: string,
  texts: CardTexts,
  summaryStatus: string,
  expanded: { title: boolean; host?: boolean; subtitle: boolean; detail: boolean },
): RowLayoutSignature {
  const fieldKeys: Record<FindField, string> = {
    reason: texts.reason,
    title: `${expanded.title ? "1" : "0"}\u0000${texts.title}`,
    host: `${expanded.host === true ? "1" : "0"}\u0000${texts.host ?? ""}`,
    subtitle: `${expanded.subtitle ? "1" : "0"}\u0000${texts.subtitle ?? ""}`,
    headline: texts.headline,
    detail: `${expanded.detail ? "1" : "0"}\u0000${texts.detail ?? ""}`,
    summary: `${summaryStatus}\u0000${texts.summary ?? ""}`,
    summaryError: texts.summaryError ?? "",
  };
  const rowSignature = [
    key,
    fieldKeys.reason,
    fieldKeys.title,
    fieldKeys.host,
    fieldKeys.subtitle,
    fieldKeys.headline,
    fieldKeys.detail,
    fieldKeys.summary,
    fieldKeys.summaryError,
  ].join("\u0001");
  return { rowKey: key, key: rowSignature, fieldKeys };
}

/**
 * Maps a `[start, end)` match span inside `text` to its vertical bounds using
 * the visual line boxes reported by React Native's `onTextLayout`.
 */
export function locateMatchInLines(
  text: string,
  lines: readonly TextLineLayout[],
  start: number,
  end: number,
): VerticalRect | null {
  if (lines.length === 0 || end <= start) return null;

  let cursor = 0;
  let firstLine: TextLineLayout | null = null;
  let lastLine: TextLineLayout | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;

    if (line.text.length === 0) {
      if (text[cursor] === "\r" && text[cursor + 1] === "\n") cursor += 2;
      else if (text[cursor] === "\n") cursor += 1;
      continue;
    }

    if (cursor < text.length && !text.startsWith(line.text, cursor)) {
      const found = text.indexOf(line.text, cursor);
      if (found !== -1 && text.slice(cursor, found).trim() === "") {
        cursor = found;
      }
    }

    const lineStart = cursor;
    const lineEnd = lineStart + line.text.length;
    cursor = lineEnd;

    if (lineEnd > start && lineStart < end) {
      if (firstLine === null) firstLine = line;
      lastLine = line;
    }
  }

  if (firstLine === null || lastLine === null) return null;
  const top = firstLine.y;
  const bottom = Math.max(firstLine.y + firstLine.height, lastLine.y + lastLine.height);
  return { y: Math.max(0, top), height: Math.max(1, bottom - top) };
}

/**
 * Estimates an occurrence's vertical box inside a measured `<Text>` field when
 * neither DOM measurement nor `onTextLayout` line boxes are available.
 */
export function estimateOccurrenceRect(
  fieldRect: VerticalRect,
  text: string,
  start: number,
  field: FindField,
): VerticalRect {
  const lineHeight = DEFAULT_LINE_HEIGHT[field];
  if (fieldRect.height <= lineHeight * 1.5 || text.length === 0) {
    return { y: fieldRect.y, height: fieldRect.height };
  }
  const ratio = Math.min(1, Math.max(0, start / text.length));
  const maxOffset = Math.max(0, fieldRect.height - lineHeight);
  const offset = Math.round(ratio * maxOffset);
  return {
    y: fieldRect.y + offset,
    height: Math.min(lineHeight, fieldRect.height),
  };
}

/**
 * Computes the ScrollView `y` offset that brings `target` into comfortable view.
 * Uses `max(contentHeight, targetBottom)` so a stale, smaller `contentHeight`
 * before `onContentSizeChange` fires never under-clamps a newly expanded card.
 */
export function computeMatchScrollY(
  target: VerticalRect,
  viewportHeight: number,
  contentHeight: number,
): number {
  const headroom =
    viewportHeight > 0
      ? Math.min(72, Math.max(12, Math.floor((viewportHeight - target.height) * 0.25)))
      : 12;
  const desired = Math.max(0, target.y - headroom);
  if (viewportHeight > 0 && contentHeight > 0) {
    const effectiveContent = Math.max(contentHeight, target.y + target.height);
    const maxScrollY = Math.max(0, effectiveContent - viewportHeight);
    return Math.min(maxScrollY, desired);
  }
  return desired;
}

export interface FindScrollTracker {
  /**
   * Updates card/list/expansion/compact metadata and returns whether to scroll now or wait for layout.
   * `null` means find is closed and forgets manual scrolling; a `NoMatchTarget` keeps it.
   */
  syncTarget(
    target: ActiveScrollTarget | NoMatchTarget | null,
    rows: readonly RowLayoutSignature[],
    compact: boolean,
    measureDom?: () => VerticalRect | null,
  ): SyncTargetResult;
  /** Records a card's layout in ScrollView content coordinates. */
  recordCardLayout(rowKey: string, rect: VerticalRect, measureDom?: () => VerticalRect | null): number | null;
  /** Records a container group's Y offset inside a card (`top`, `body`, `summary`). */
  recordGroupLayout(
    rowKey: string,
    group: Exclude<FieldGroup, "card">,
    y: number,
    measureDom?: () => VerticalRect | null,
  ): number | null;
  /** Records a field's layout relative to its group inside a card. */
  recordFieldLayout(
    rowKey: string,
    field: FindField,
    group: FieldGroup,
    rect: VerticalRect,
    measureDom?: () => VerticalRect | null,
  ): number | null;
  /** Records visual line boxes from `Text`'s `onTextLayout`. */
  recordFieldTextLayout(
    rowKey: string,
    field: FindField,
    lines: readonly TextLineLayout[],
    measureDom?: () => VerticalRect | null,
  ): number | null;
  /** Records `ScrollView` viewport resize (`onLayout`). */
  recordViewportLayout(
    width: number,
    height: number,
    measureDom?: () => VerticalRect | null,
  ): SyncTargetResult;
  /** Records `ScrollView` content size change (`onContentSizeChange`). */
  recordContentSizeChange(
    width: number,
    height: number,
    measureDom?: () => VerticalRect | null,
  ): number | null;
  /** Resolves a deferred scroll when a layout change ended up keeping identical geometry. */
  flushPending(measureDom?: () => VerticalRect | null): number | null;
  /** Stops passive re-scrolling after the user manually scrolls away until the next find action. */
  markUserScrolled(): void;
  /** Clears any active find scroll target (e.g. when the find bar closes). */
  clearTarget(): void;
  /** Reads the latest recorded Y of a card (used for the popover `agent` focus param). */
  getCardY(rowKey: string): number | undefined;
}

/**
 * Tracks card, field, and text-line geometry across layout passes so find
 * navigation scrolls to the active occurrence (not the card's top) and never
 * settles on stale cached coordinates after expansions, list changes, or resizes.
 */
export function createFindScrollTracker(): FindScrollTracker {
  const cards = new Map<string, CardMeasurements>();
  let prevRows: readonly RowLayoutSignature[] = [];
  let prevCompact: boolean | null = null;
  let viewportWidth = 0;
  let viewportHeight = 0;
  let contentHeight = 0;

  let layoutGen = 0;
  let activeTarget: ActiveScrollTarget | null = null;
  let activeNavTick: number | null = null;
  let userScrolled = false;
  let lastScrolledY: number | null = null;

  function ensureCard(rowKey: string): CardMeasurements {
    let entry = cards.get(rowKey);
    if (entry === undefined) {
      entry = {
        card: null,
        groups: {},
        fields: {},
        lines: {},
        requiredCardGen: 0,
        requiredFieldGen: {},
      };
      cards.set(rowKey, entry);
    }
    return entry;
  }

  function invalidateAllFields(cardEntry: CardMeasurements, gen: number): void {
    cardEntry.lines = {};
    for (let i = 0; i < FIND_FIELDS.length; i += 1) {
      const field = FIND_FIELDS[i];
      if (field !== undefined) {
        cardEntry.requiredFieldGen[field] = gen;
      }
    }
  }

  function pruneRemoved(rows: readonly RowLayoutSignature[]): void {
    const keep = new Set<string>();
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row !== undefined) keep.add(row.rowKey);
    }
    cards.forEach((_value, rowKey) => {
      if (!keep.has(rowKey)) cards.delete(rowKey);
    });
  }

  function resolveMeasuredRect(
    target: ActiveScrollTarget,
    measureDom?: () => VerticalRect | null,
  ): VerticalRect | null {
    const domRect = measureDom?.() ?? null;
    if (domRect !== null) return domRect;

    const cardEntry = cards.get(target.match.rowKey);
    if (cardEntry === undefined || cardEntry.card === null) return null;

    const fieldEntry = cardEntry.fields[target.match.field];
    if (fieldEntry === undefined) {
      return null;
    }

    let groupY = 0;
    if (fieldEntry.group !== "card") {
      const group = cardEntry.groups[fieldEntry.group];
      if (group === undefined) return null;
      groupY = group.value;
    }

    const fieldAbsRect: VerticalRect = {
      y: cardEntry.card.value.y + groupY + fieldEntry.rect.value.y,
      height: fieldEntry.rect.value.height,
    };

    const fieldLines = cardEntry.lines[target.match.field];
    if (fieldLines !== undefined) {
      const lineRect = locateMatchInLines(
        target.fieldText,
        fieldLines.value,
        target.match.start,
        target.match.end,
      );
      if (lineRect !== null) {
        return {
          y: fieldAbsRect.y + lineRect.y,
          height: lineRect.height,
        };
      }
    }

    return estimateOccurrenceRect(fieldAbsRect, target.fieldText, target.match.start, target.match.field);
  }

  function isCardAwaitingLayout(cardEntry: CardMeasurements, field: FindField): boolean {
    if (cardEntry.requiredCardGen > 0) {
      if (cardEntry.card === null || cardEntry.card.gen < cardEntry.requiredCardGen) {
        return true;
      }
    }

    const requiredFieldGen = cardEntry.requiredFieldGen[field] ?? 0;
    if (requiredFieldGen > 0) {
      const fieldEntry = cardEntry.fields[field];
      if (fieldEntry === undefined) return true;
      const fieldLines = cardEntry.lines[field];
      const fieldFresh =
        fieldEntry.rect.gen >= requiredFieldGen ||
        (fieldLines !== undefined && fieldLines.gen >= requiredFieldGen);
      const groupFresh =
        fieldEntry.group !== "card" &&
        (cardEntry.groups[fieldEntry.group]?.gen ?? -1) >= requiredFieldGen;
      if (!fieldFresh && !groupFresh) {
        return true;
      }
    }

    return false;
  }

  function isActiveAwaitingLayout(): boolean {
    if (activeTarget === null) return false;
    const cardEntry = cards.get(activeTarget.match.rowKey);
    if (cardEntry === undefined) return true;
    return isCardAwaitingLayout(cardEntry, activeTarget.match.field);
  }

  function clearActiveRequirements(): void {
    if (activeTarget === null) return;
    const cardEntry = cards.get(activeTarget.match.rowKey);
    if (cardEntry === undefined) return;
    cardEntry.requiredCardGen = 0;
    delete cardEntry.requiredFieldGen[activeTarget.match.field];
  }

  function tryScroll(measureDom?: () => VerticalRect | null, allowStale = false): number | null {
    if (activeTarget === null || userScrolled) return null;

    // On web, DOM layout is synchronous after commit, so a live DOM measurement
    // is always fresh even when RNW `onLayout` hasn't fired yet.
    const domRect = measureDom?.() ?? null;
    if (domRect !== null) {
      clearActiveRequirements();
      const scrollY = computeMatchScrollY(domRect, viewportHeight, contentHeight);
      if (lastScrolledY !== null && Math.abs(scrollY - lastScrolledY) < 1) return null;
      lastScrolledY = scrollY;
      return scrollY;
    }

    if (!allowStale && isActiveAwaitingLayout()) {
      return null;
    }

    const rect = resolveMeasuredRect(activeTarget);
    if (rect === null) return null;

    clearActiveRequirements();
    const scrollY = computeMatchScrollY(rect, viewportHeight, contentHeight);
    if (lastScrolledY !== null && Math.abs(scrollY - lastScrolledY) < 1) return null;
    lastScrolledY = scrollY;
    return scrollY;
  }

  function syncTarget(
    target: ActiveScrollTarget | NoMatchTarget | null,
    rows: readonly RowLayoutSignature[],
    compact: boolean,
    measureDom?: () => VerticalRect | null,
  ): SyncTargetResult {
    pruneRemoved(rows);
    const previousRows = prevRows;

    const compactChanged = prevCompact !== null && prevCompact !== compact;
    let firstChangedIndex = rows.length;
    if (compactChanged) {
      firstChangedIndex = 0;
    } else if (previousRows.length > 0) {
      const limit = Math.max(previousRows.length, rows.length);
      for (let i = 0; i < limit; i += 1) {
        if (previousRows[i]?.key !== rows[i]?.key) {
          firstChangedIndex = i;
          break;
        }
      }
    }

    const prevIndexByRow = new Map<string, number>();
    const prevSigByRow = new Map<string, RowLayoutSignature>();
    for (let i = 0; i < previousRows.length; i += 1) {
      const row = previousRows[i];
      if (row !== undefined) {
        prevIndexByRow.set(row.rowKey, i);
        prevSigByRow.set(row.rowKey, row);
      }
    }

    const anyLayoutChanged = compactChanged || firstChangedIndex < Math.max(previousRows.length, rows.length);
    if (anyLayoutChanged) {
      layoutGen += 1;
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        if (row === undefined) continue;
        const oldSig = prevSigByRow.get(row.rowKey);
        const oldIndex = prevIndexByRow.get(row.rowKey);
        const indexChanged = oldIndex !== undefined && oldIndex !== i;
        const rowAboveChanged = firstChangedIndex < i || indexChanged;
        const rowSelfChanged = compactChanged || (oldSig !== undefined && oldSig.key !== row.key);

        if (rowAboveChanged || rowSelfChanged) {
          const cardEntry = ensureCard(row.rowKey);
          if (rowAboveChanged) {
            cardEntry.requiredCardGen = layoutGen;
          }
          if (compactChanged) {
            invalidateAllFields(cardEntry, layoutGen);
          } else if (oldSig !== undefined && oldSig.key !== row.key) {
            let firstChangedFieldIdx = FIND_FIELDS.length;
            for (let f = 0; f < FIND_FIELDS.length; f += 1) {
              const field = FIND_FIELDS[f];
              if (field === undefined) continue;
              if (oldSig.fieldKeys[field] !== row.fieldKeys[field]) {
                // Only drop line measurements for fields whose own text or clamp changed;
                // React Native skips onTextLayout for unchanged sibling fields.
                delete cardEntry.lines[field];
                if (firstChangedFieldIdx === FIND_FIELDS.length) {
                  firstChangedFieldIdx = f;
                }
              }
            }
            for (let f = firstChangedFieldIdx; f < FIND_FIELDS.length; f += 1) {
              const field = FIND_FIELDS[f];
              if (field !== undefined) {
                cardEntry.requiredFieldGen[field] = layoutGen;
              }
            }
          }
        }
      }
    }

    prevRows = rows;
    prevCompact = compact;

    if (target === null) {
      clearTarget();
      return { scrollY: null, awaitingLayout: false };
    }

    const explicitNav = activeNavTick === null || target.navTick !== activeNavTick;
    activeNavTick = target.navTick;
    if (explicitNav) {
      userScrolled = false;
      lastScrolledY = null;
    }

    if (target.match === null) {
      activeTarget = null;
      lastScrolledY = null;
      return { scrollY: null, awaitingLayout: false };
    }

    const firstMatchAfterGap = activeTarget === null;
    activeTarget = target;

    const targetIndex = rows.findIndex((row) => row.rowKey === target.match.rowKey);
    const prevTargetIndex = prevIndexByRow.get(target.match.rowKey) ?? -1;
    const oldTargetSig = prevSigByRow.get(target.match.rowKey);
    const newTargetSig = targetIndex === -1 ? undefined : rows[targetIndex];
    const indexChanged = prevTargetIndex !== -1 && targetIndex !== -1 && prevTargetIndex !== targetIndex;
    const aboveChanged = targetIndex !== -1 && (firstChangedIndex < targetIndex || indexChanged);
    const selfChanged =
      compactChanged ||
      (oldTargetSig !== undefined && newTargetSig !== undefined && oldTargetSig.key !== newTargetSig.key);

    if (!explicitNav && !firstMatchAfterGap && !aboveChanged && !selfChanged) {
      return {
        scrollY: null,
        awaitingLayout: !userScrolled && isActiveAwaitingLayout(),
      };
    }

    const scrollY = tryScroll(measureDom, false);
    const awaitingLayout =
      scrollY === null &&
      !userScrolled &&
      (isActiveAwaitingLayout() || resolveMeasuredRect(target, measureDom) === null);
    return { scrollY, awaitingLayout };
  }

  function recordCardLayout(
    rowKey: string,
    rect: VerticalRect,
    measureDom?: () => VerticalRect | null,
  ): number | null {
    const entry = ensureCard(rowKey);
    entry.card = { value: rect, gen: layoutGen };
    if (activeTarget === null || activeTarget.match.rowKey !== rowKey) return null;
    return tryScroll(measureDom, false);
  }

  function recordGroupLayout(
    rowKey: string,
    group: Exclude<FieldGroup, "card">,
    y: number,
    measureDom?: () => VerticalRect | null,
  ): number | null {
    const entry = ensureCard(rowKey);
    entry.groups[group] = { value: y, gen: layoutGen };
    if (activeTarget === null || activeTarget.match.rowKey !== rowKey) return null;
    return tryScroll(measureDom, false);
  }

  function recordFieldLayout(
    rowKey: string,
    field: FindField,
    group: FieldGroup,
    rect: VerticalRect,
    measureDom?: () => VerticalRect | null,
  ): number | null {
    const entry = ensureCard(rowKey);
    entry.fields[field] = {
      group,
      rect: { value: rect, gen: layoutGen },
    };
    if (activeTarget === null || activeTarget.match.rowKey !== rowKey) return null;
    return tryScroll(measureDom, false);
  }

  function recordFieldTextLayout(
    rowKey: string,
    field: FindField,
    lines: readonly TextLineLayout[],
    measureDom?: () => VerticalRect | null,
  ): number | null {
    const entry = ensureCard(rowKey);
    entry.lines[field] = { value: lines, gen: layoutGen };
    if (
      activeTarget === null ||
      activeTarget.match.rowKey !== rowKey ||
      activeTarget.match.field !== field
    ) {
      return null;
    }
    return tryScroll(measureDom, false);
  }

  function recordViewportLayout(
    width: number,
    height: number,
    measureDom?: () => VerticalRect | null,
  ): SyncTargetResult {
    const widthChanged = viewportWidth > 0 && Math.abs(width - viewportWidth) >= 1;
    const heightChanged = Math.abs(height - viewportHeight) >= 1;
    viewportWidth = width;
    viewportHeight = height;

    if (widthChanged) {
      layoutGen += 1;
      cards.forEach((cardEntry) => {
        cardEntry.requiredCardGen = layoutGen;
        invalidateAllFields(cardEntry, layoutGen);
      });
    }

    if (!widthChanged && !heightChanged) {
      return {
        scrollY: null,
        awaitingLayout: !userScrolled && isActiveAwaitingLayout(),
      };
    }

    const scrollY = tryScroll(measureDom, false);
    const awaitingLayout = scrollY === null && activeTarget !== null && !userScrolled && isActiveAwaitingLayout();
    return { scrollY, awaitingLayout };
  }

  function recordContentSizeChange(
    _width: number,
    height: number,
    measureDom?: () => VerticalRect | null,
  ): number | null {
    contentHeight = height;
    if (activeTarget === null || userScrolled) return null;
    return tryScroll(measureDom, false);
  }

  function flushPending(measureDom?: () => VerticalRect | null): number | null {
    if (activeTarget === null || userScrolled) return null;
    if (!isActiveAwaitingLayout()) return null;
    return tryScroll(measureDom, true);
  }

  function markUserScrolled(): void {
    userScrolled = true;
    clearActiveRequirements();
  }

  function clearTarget(): void {
    activeTarget = null;
    activeNavTick = null;
    userScrolled = false;
    lastScrolledY = null;
  }

  function getCardY(rowKey: string): number | undefined {
    return cards.get(rowKey)?.card?.value.y;
  }

  return {
    syncTarget,
    recordCardLayout,
    recordGroupLayout,
    recordFieldLayout,
    recordFieldTextLayout,
    recordViewportLayout,
    recordContentSizeChange,
    flushPending,
    markUserScrolled,
    clearTarget,
    getCardY,
  };
}
