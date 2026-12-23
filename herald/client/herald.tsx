/**
 * The Herald screen: every agent waiting on the user, each with the sentence
 * Herald wrote for it, a button to open the session, and a button to hear it
 * again. Opened with an `agent` param — the sidebar popover does that — it
 * scrolls that agent's card into view and outlines it.
 *
 * Two sources, joined by agent id in `client/rows.ts` and loaded by
 * `client/waiting.ts`, which the sidebar row reads too — and loaded from every connected host, so
 * a card names its host once there is more than one, opens the agent on that host and is spoken
 * again by that host's announcer. An agent Paseo flags
 * that Herald has no entry for (an event before the plugin loaded, say) is
 * still listed, with what Paseo knows about the reason — unless the flag is a
 * finished turn, which has nothing left to act on and is left out.
 *
 * Async **function expressions**, never async arrows, anywhere in this file:
 * the app `eval`s the client bundle, and Hermes's eval compiler on iOS and
 * Android evaluates an async arrow to `undefined`. Same reason every closure
 * over a list element goes through `.map`, never a `for…of` body.
 */
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  type TextInput as NativeTextInput,
  type TextInputKeyPressEventData,
  type TextLayoutEvent,
} from "react-native";

import { getAnnouncer, isMutedHere, setMutedHere, speechText } from "./announcer";
import {
  buildFindIndex,
  cardTexts,
  findFieldKey,
  formatMatchStatus,
  matchRefOf,
  preserveMatchIndex,
  segmentText,
  stepMatchIndex,
  type FindField,
  type FindIndex,
  type FindMatch,
  type FindMatchRef,
} from "./find";
import {
  buildRowLayoutSignature,
  createFindScrollTracker,
  type FieldGroup,
  type TextLineLayout,
  type VerticalRect,
} from "./find-scroll";
import { heraldHosts, type HeraldReplay } from "./hosts";
import {
  lookOf,
  relativeTime,
  rowKey,
  toneColor,
  withAlpha,
  workspaceKey,
  type Row,
} from "./rows";
import { focusedAgentId, focusedHostId, isFocused } from "./screen";
import { useWaiting, useWaitingNudges } from "./waiting";
import {
  canPlaySpeech,
  focusAndSelectInput,
  measureMatchInScrollView,
  speechPlatform,
  subscribeFindShortcuts,
  subscribeScrollUserIntent,
} from "./web";

/**
 * Opening the settings screen is a `PluginClientContext` capability:
 * `PluginScreenProps` carries no `openSettings`, so the screen cannot reach
 * its own settings on its own. `index.client.tsx` has the context and hands the
 * opener down here at contribution time — which happens before any screen can
 * mount — and the header button calls it. Module scope belongs to this client's
 * bundle eval, the same place the other plugins here keep their surface caches.
 */
let openSettingsScreen: ((id: string) => void) | null = null;

export function bindSettingsOpener(open: ((id: string) => void) | null): void {
  openSettingsScreen = open;
}

/**
 * What can replay a row on its own host, or null when no Herald runs there. A row is replayed by
 * its owning host's announcer — its voice, its settings, its daemon's renderer — not the mounted
 * host's. The mounted host's own announcer is the fallback for its own rows, in case its
 * registration has not resolved its server id.
 */
function replayFor(row: Row, mountedHostId: string): HeraldReplay | null {
  return heraldHosts.find(row.serverId)?.replay ?? (row.serverId === mountedHostId ? getAnnouncer() : null);
}

/** Extends the header buttons' touch area, since compact ones are small; sideways only to the middle of the 8 px gap. */
const TOOL_BUTTON_HIT_SLOP = { top: 8, bottom: 8, left: 4, right: 4 };

const TEST_SENTENCE = "This is Herald. Your agents will be announced like this.";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Styles

function useStyles({ theme, layout }: PluginScreenProps) {
  return useMemo(() => {
    const { colors } = theme;
    const separator = withAlpha(colors.foregroundMuted, "33");
    const pad = layout.compact ? 12 : 16;
    return {
      screen: { flex: 1, backgroundColor: colors.surface0 },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: pad,
        paddingVertical: layout.compact ? 10 : 12,
        borderBottomWidth: 1,
        borderBottomColor: separator,
      },
      title: { color: colors.foreground, fontSize: layout.compact ? 17 : 19, fontWeight: "600" as const },
      count: {
        color: colors.accentForeground,
        backgroundColor: colors.accent,
        borderRadius: 10,
        paddingHorizontal: 7,
        paddingVertical: 1,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      spacer: { flex: 1 },
      toolButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        // Five icon buttons, the title and the count have to fit a 320 px screen.
        paddingHorizontal: layout.compact ? 5 : 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: separator,
      },
      toolButtonActive: {
        borderColor: colors.accent,
        backgroundColor: withAlpha(colors.accent, "1a"),
      },
      toolButtonText: { color: colors.foreground, fontSize: 13 },
      findBar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: pad,
        paddingVertical: 8,
        backgroundColor: colors.surface1,
        borderBottomWidth: 1,
        borderBottomColor: separator,
      },
      findField: {
        flex: 1,
        minWidth: 0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: separator,
        backgroundColor: colors.surface0,
      },
      findFieldFocused: {
        borderColor: colors.accent,
      },
      findInput: {
        flex: 1,
        minWidth: 0,
        color: colors.foreground,
        fontSize: 13,
        paddingHorizontal: 0,
        paddingVertical: 2,
        outlineWidth: 0,
        outlineColor: "transparent",
      },
      findStatus: {
        flexShrink: 0,
        color: colors.foregroundMuted,
        fontSize: 12,
      },
      findStatusEmpty: {
        color: colors.statusDanger,
      },
      findButton: {
        alignItems: "center" as const,
        justifyContent: "center" as const,
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: separator,
      },
      findButtonDisabled: {
        opacity: 0.4,
      },
      match: {
        backgroundColor: withAlpha(colors.statusWarning, "38"),
        borderRadius: 2,
      },
      matchActive: {
        backgroundColor: colors.statusWarning,
        color: colors.surface0,
        borderRadius: 2,
      },
      hint: {
        color: colors.foregroundMuted,
        fontSize: 12,
        paddingHorizontal: pad,
        paddingTop: 8,
        lineHeight: 17,
      },
      banner: {
        marginHorizontal: pad,
        marginTop: 10,
        padding: 10,
        borderRadius: 8,
        backgroundColor: withAlpha(colors.statusDanger, "22"),
      },
      bannerText: { color: colors.statusDanger, fontSize: 13 },
      list: { padding: pad, gap: 10 },
      empty: { padding: pad * 2, alignItems: "center" as const, gap: 8 },
      emptyTitle: { color: colors.foreground, fontSize: 15, fontWeight: "600" as const },
      emptyText: { color: colors.foregroundMuted, fontSize: 13, textAlign: "center" as const },
      card: {
        backgroundColor: colors.surface1,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: separator,
        padding: layout.compact ? 12 : 14,
        gap: 8,
      },
      cardTop: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      // An expanded title takes its own line when the pills beside it leave too little room.
      cardTopExpanded: { flexWrap: "wrap" as const },
      cardTitle: { color: colors.foreground, fontSize: 15, fontWeight: "600" as const, flexShrink: 1, minWidth: 0 },
      cardMeta: { color: colors.foregroundMuted, fontSize: 12 },
      reasonPill: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
      },
      reasonText: { fontSize: 12, fontWeight: "600" as const },
      headline: { color: colors.foreground, fontSize: 14, lineHeight: 20 },
      detail: { color: colors.foregroundMuted, fontSize: 13, lineHeight: 18 },
      summary: { color: colors.foreground, fontSize: 14, lineHeight: 20, fontStyle: "italic" as const },
      summaryMuted: { color: colors.foregroundMuted, fontSize: 14, lineHeight: 20, fontStyle: "italic" as const },
      pending: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      pendingText: { color: colors.foregroundMuted, fontSize: 13 },
      cardPressed: { backgroundColor: colors.surface2 },
      cardFocused: { borderColor: colors.accent },
      cardMatched: { borderColor: colors.statusWarning },
      hostPill: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: separator,
      },
      hostText: { color: colors.foregroundMuted, fontSize: 12 },
      speaker: { padding: 4 },
    };
  }, [theme, layout.compact]);
}

type Styles = ReturnType<typeof useStyles>;

// ---------------------------------------------------------------------------
// Rows

interface RowCardProps {
  row: Row;
  workspaceNames: Record<string, string>;
  /** The agent the screen was opened on, from the sidebar popover. */
  focused: boolean;
  /** Whether the active find match sits inside this card. */
  activeMatched: boolean;
  /** Which field in this card holds the active find match, if any. */
  activeMatchField: FindField | null;
  findIndex: FindIndex | null;
  activeMatchIndex: number | null;
  props: PluginScreenProps;
  styles: Styles;
  /** Name the row's host: more than one is connected. */
  showHost: boolean;
  /** Whether an announcer runs on the row's host to say it again. */
  canSpeakHere: boolean;
  onOpen: ((row: Row) => void) | null;
  onSpeak: (row: Row) => void;
  /** Layout callbacks used to scroll the focused card or active match into view. */
  onCardPlaced: (key: string, rect: VerticalRect) => void;
  onGroupPlaced: (key: string, group: Exclude<FieldGroup, "card">, y: number) => void;
  onFieldPlaced: (key: string, field: FindField, group: FieldGroup, rect: VerticalRect) => void;
  onFieldTextLayout: (key: string, field: FindField, lines: readonly TextLineLayout[]) => void;
  onActiveMatchNode: (matchIndex: number, node: unknown) => void;
}

function renderHighlighted(
  text: string,
  matches: readonly FindMatch[] | undefined,
  activeMatchIndex: number | null,
  styles: Styles,
  onActiveMatchNode: (matchIndex: number, node: unknown) => void,
) {
  if (matches === undefined || matches.length === 0) return text;
  return segmentText(text, matches).map((segment, index) => {
    if (segment.matchIndex === null) return segment.text;
    const matchIndex = segment.matchIndex;
    const isActive = matchIndex === activeMatchIndex;
    return (
      <Text
        key={index}
        {...(isActive ? { ref: (node: unknown) => onActiveMatchNode(matchIndex, node) } : {})}
        style={isActive ? styles.matchActive : styles.match}
      >
        {segment.text}
      </Text>
    );
  });
}

/**
 * The whole card opens the session; the speaker right after the title says
 * the sentence again — beside the title, not at the card's edge, so it is seen. Nested pressables: the speaker takes the touch
 * and the card does not also open.
 */
function RowCard({
  row,
  workspaceNames,
  focused,
  activeMatched,
  activeMatchField,
  findIndex,
  activeMatchIndex,
  props,
  styles,
  showHost,
  canSpeakHere,
  onOpen,
  onSpeak,
  onCardPlaced,
  onGroupPlaced,
  onFieldPlaced,
  onFieldTextLayout,
  onActiveMatchNode,
}: RowCardProps) {
  const key = rowKey(row.serverId, row.agentId);
  const look = lookOf(row.reason);
  const color = toneColor(props.theme, look.tone);
  const muted = props.theme.colors.foregroundMuted;
  const entry = row.entry;
  const texts = cardTexts(row, workspaceNames, showHost);
  const spoken = entry === null ? null : speechText(entry);
  // Hidden outright where nothing can play it, rather than offered and failing.
  const canSpeakRow = canPlaySpeech() && canSpeakHere && (entry === null || spoken !== null);

  const matchesFor = (field: FindField) => findIndex?.byField.get(findFieldKey(key, field));
  const detailMatches = matchesFor("detail");
  const detailHasMatch = detailMatches !== undefined && detailMatches.length > 0;
  const titleExpanded = activeMatchField === "title";
  const hostExpanded = activeMatchField === "host";
  const subtitleExpanded = activeMatchField === "subtitle";

  const placeField = (field: FindField, group: FieldGroup) => (event: LayoutChangeEvent) =>
    onFieldPlaced(key, field, group, event.nativeEvent.layout);
  const placeTextLines = (field: FindField) => (event: TextLayoutEvent) =>
    onFieldTextLayout(key, field, event.nativeEvent.lines);

  let summaryNode: ReactElement | null;
  if (entry === null) {
    summaryNode = null;
  } else if (entry.summary.status === "pending") {
    summaryNode = (
      <View
        style={styles.pending}
        onLayout={(event) => onGroupPlaced(key, "summary", event.nativeEvent.layout.y)}
      >
        <ActivityIndicator size="small" color={muted} />
        <Text
          style={styles.pendingText}
          onLayout={placeField("summary", "summary")}
          onTextLayout={placeTextLines("summary")}
        >
          {renderHighlighted(texts.summary ?? "", matchesFor("summary"), activeMatchIndex, styles, onActiveMatchNode)}
        </Text>
      </View>
    );
  } else if (entry.summary.status === "ready") {
    summaryNode = (
      <Text
        style={styles.summary}
        onLayout={placeField("summary", "card")}
        onTextLayout={placeTextLines("summary")}
      >
        {renderHighlighted(texts.summary ?? "", matchesFor("summary"), activeMatchIndex, styles, onActiveMatchNode)}
      </Text>
    );
  } else if (entry.summary.status === "failed") {
    summaryNode = (
      <View
        style={{ gap: 2 }}
        onLayout={(event) => onGroupPlaced(key, "summary", event.nativeEvent.layout.y)}
      >
        <Text
          style={styles.summaryMuted}
          onLayout={placeField("summary", "summary")}
          onTextLayout={placeTextLines("summary")}
        >
          {renderHighlighted(texts.summary ?? "", matchesFor("summary"), activeMatchIndex, styles, onActiveMatchNode)}
        </Text>
        <Text
          style={styles.cardMeta}
          onLayout={placeField("summaryError", "summary")}
          onTextLayout={placeTextLines("summaryError")}
        >
          {renderHighlighted(
            texts.summaryError ?? "",
            matchesFor("summaryError"),
            activeMatchIndex,
            styles,
            onActiveMatchNode,
          )}
        </Text>
      </View>
    );
  } else {
    summaryNode = (
      <Text
        style={styles.cardMeta}
        onLayout={placeField("summary", "card")}
        onTextLayout={placeTextLines("summary")}
      >
        {renderHighlighted(texts.summary ?? "", matchesFor("summary"), activeMatchIndex, styles, onActiveMatchNode)}
      </Text>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open ${texts.title}${showHost ? ` on ${row.hostLabel}` : ""}`}
      disabled={onOpen === null}
      onPress={onOpen === null ? undefined : () => onOpen(row)}
      onLayout={(event) => onCardPlaced(key, event.nativeEvent.layout)}
      style={({ pressed }) => [
        styles.card,
        focused ? styles.cardFocused : null,
        activeMatched ? styles.cardMatched : null,
        pressed ? styles.cardPressed : null,
      ]}
    >
      <View
        style={[styles.cardTop, titleExpanded ? styles.cardTopExpanded : null]}
        onLayout={(event) => onGroupPlaced(key, "top", event.nativeEvent.layout.y)}
      >
        <View
          style={[styles.reasonPill, { backgroundColor: withAlpha(color, "22") }]}
          onLayout={placeField("reason", "top")}
        >
          <Icon name={look.icon} size={13} color={color} />
          <Text style={[styles.reasonText, { color }]}>
            {renderHighlighted(texts.reason, matchesFor("reason"), activeMatchIndex, styles, onActiveMatchNode)}
          </Text>
        </View>
        <Text
          style={styles.cardTitle}
          {...(titleExpanded ? {} : { numberOfLines: 1 })}
          onLayout={placeField("title", "top")}
          onTextLayout={placeTextLines("title")}
        >
          {renderHighlighted(texts.title, matchesFor("title"), activeMatchIndex, styles, onActiveMatchNode)}
        </Text>
        {showHost ? (
          <View style={styles.hostPill} onLayout={placeField("host", "top")}>
            <Text
              style={styles.hostText}
              {...(hostExpanded ? {} : { numberOfLines: 1 })}
              onTextLayout={placeTextLines("host")}
            >
              {renderHighlighted(
                texts.host ?? row.hostLabel,
                matchesFor("host"),
                activeMatchIndex,
                styles,
                onActiveMatchNode,
              )}
            </Text>
          </View>
        ) : null}
        {canSpeakRow ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Speak the summary for ${texts.title}`}
            hitSlop={8}
            onPress={() => onSpeak(row)}
            style={styles.speaker}
          >
            <Icon name="Volume2" size={16} color={props.theme.colors.foreground} />
          </Pressable>
        ) : null}
        <View style={styles.spacer} />
        <Text style={styles.cardMeta}>{relativeTime(row.at)}</Text>
      </View>
      {texts.subtitle === null ? null : (
        <Text
          style={styles.cardMeta}
          {...(subtitleExpanded ? {} : { numberOfLines: 1 })}
          onLayout={placeField("subtitle", "card")}
          onTextLayout={placeTextLines("subtitle")}
        >
          {renderHighlighted(texts.subtitle, matchesFor("subtitle"), activeMatchIndex, styles, onActiveMatchNode)}
        </Text>
      )}
      {entry === null ? (
        <View
          style={{ gap: 2 }}
          onLayout={(event) => onGroupPlaced(key, "body", event.nativeEvent.layout.y)}
        >
          <Text
            style={styles.headline}
            onLayout={placeField("headline", "body")}
            onTextLayout={placeTextLines("headline")}
          >
            {renderHighlighted(texts.headline, matchesFor("headline"), activeMatchIndex, styles, onActiveMatchNode)}
          </Text>
          <Text
            style={styles.detail}
            onLayout={placeField("detail", "body")}
            onTextLayout={placeTextLines("detail")}
          >
            {renderHighlighted(texts.detail ?? "", detailMatches, activeMatchIndex, styles, onActiveMatchNode)}
          </Text>
        </View>
      ) : (
        <View
          style={{ gap: 2 }}
          onLayout={(event) => onGroupPlaced(key, "body", event.nativeEvent.layout.y)}
        >
          <Text
            style={styles.headline}
            onLayout={placeField("headline", "body")}
            onTextLayout={placeTextLines("headline")}
          >
            {renderHighlighted(texts.headline, matchesFor("headline"), activeMatchIndex, styles, onActiveMatchNode)}
          </Text>
          {texts.detail === null ? null : (
            <Text
              style={styles.detail}
              {...(detailHasMatch ? {} : { numberOfLines: 4 })}
              onLayout={placeField("detail", "body")}
              onTextLayout={placeTextLines("detail")}
            >
              {renderHighlighted(texts.detail, detailMatches, activeMatchIndex, styles, onActiveMatchNode)}
            </Text>
          )}
        </View>
      )}
      {summaryNode}
    </Pressable>
  );
}

// ---------------------------------------------------------------------------
// Screen

export function HeraldScreen(props: PluginScreenProps) {
  const styles = useStyles(props);
  const toast = useToast();
  const waiting = useWaiting(props.host);
  useWaitingNudges(props.host);

  const rows = waiting.data?.rows ?? null;
  const definitive = waiting.data?.definitive ?? false;
  // Spinning only while an answer can still arrive: a terminal error is shown, not waited out.
  const loading =
    waiting.error === null &&
    (waiting.data === undefined || (waiting.data.loading && waiting.data.rows.length === 0));
  const workspaceNames = useMemo(() => waiting.data?.workspaceNames ?? {}, [waiting.data]);
  const error = waiting.error === null ? null : errorText(waiting.error);
  const failures = waiting.data?.failures ?? [];
  const showHosts = (waiting.data?.hostCount ?? 1) > 1;
  // The one shared flag, so a second mounted screen follows this one's button and the reverse.
  const muted = useSyncExternalStore(heraldHosts.subscribeMute, isMutedHere, isMutedHere);
  const [testing, setTesting] = useState(false);

  // In-window text find (Cmd+F / Ctrl+F or the header search button).
  const [findOpen, setFindOpen] = useState(false);
  const [findFocused, setFindFocused] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [rawMatchIndex, setRawMatchIndex] = useState(0);
  const [findNavTick, setFindNavTick] = useState(0);
  const screenRef = useRef<View>(null);
  const findInputRef = useRef<NativeTextInput>(null);
  const scrollTrackerRef = useRef<ReturnType<typeof createFindScrollTracker> | null>(null);
  if (scrollTrackerRef.current === null) {
    scrollTrackerRef.current = createFindScrollTracker();
  }
  const scrollTracker = scrollTrackerRef.current;
  const activeMatchNodeRef = useRef<{ matchIndex: number; node: unknown } | null>(null);
  const pendingScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedMatchRef = useRef<FindMatchRef | null>(null);

  const findIndex = useMemo(
    () => (findOpen && rows !== null ? buildFindIndex(rows, workspaceNames, findQuery, { showHosts }) : null),
    [findOpen, findQuery, rows, showHosts, workspaceNames],
  );
  const matchTotal = findIndex?.matches.length ?? 0;
  const activeMatchIndex = useMemo(
    () =>
      findOpen && findIndex !== null && matchTotal > 0
        ? preserveMatchIndex(findIndex.matches, selectedMatchRef.current, rawMatchIndex)
        : null,
    [findIndex, findNavTick, findOpen, matchTotal, rawMatchIndex],
  );
  const activeMatch =
    findIndex !== null && activeMatchIndex !== null ? (findIndex.matches[activeMatchIndex] ?? null) : null;
  const activeMatchIndexRef = useRef<number | null>(activeMatchIndex);
  activeMatchIndexRef.current = activeMatchIndex;
  const findIndexRef = useRef<FindIndex | null>(findIndex);
  findIndexRef.current = findIndex;
  const canNavigateMatches = matchTotal > 0;
  const findStatus = findOpen ? formatMatchStatus(findQuery, activeMatchIndex ?? 0, matchTotal) : "";

  useEffect(() => {
    selectedMatchRef.current = activeMatch === null ? null : matchRefOf(activeMatch);
  }, [activeMatch]);

  const clearPendingScrollTimer = useCallback(function clearPendingScrollTimer() {
    if (pendingScrollTimerRef.current !== null) {
      clearTimeout(pendingScrollTimerRef.current);
      pendingScrollTimerRef.current = null;
    }
  }, []);

  const openFind = useCallback(
    function openFind() {
      if (findOpen) {
        focusAndSelectInput(findInputRef.current);
        return;
      }
      setFindOpen(true);
      setFindNavTick((tick) => tick + 1);
    },
    [findOpen],
  );

  const closeFind = useCallback(
    function closeFind() {
      setFindOpen(false);
      setFindFocused(false);
      selectedMatchRef.current = null;
      clearPendingScrollTimer();
      scrollTracker.clearTarget();
      activeMatchNodeRef.current = null;
    },
    [clearPendingScrollTimer, scrollTracker],
  );

  const toggleFind = useCallback(
    function toggleFind() {
      if (findOpen) closeFind();
      else openFind();
    },
    [closeFind, findOpen, openFind],
  );

  const onFindQueryChange = useCallback(function onFindQueryChange(next: string) {
    selectedMatchRef.current = null;
    setFindQuery(next);
    setRawMatchIndex(0);
    setFindNavTick((tick) => tick + 1);
  }, []);

  const stepMatch = useCallback(function stepMatch(delta: 1 | -1) {
    const matches = findIndexRef.current?.matches ?? [];
    if (matches.length <= 0) return;
    const base = activeMatchIndexRef.current ?? 0;
    const nextIndex = stepMatchIndex(base, matches.length, delta);
    const next = matches[nextIndex] ?? null;
    selectedMatchRef.current = next === null ? null : matchRefOf(next);
    setRawMatchIndex(nextIndex);
    setFindNavTick((tick) => tick + 1);
  }, []);

  const nextMatch = useCallback(
    function nextMatch() {
      stepMatch(1);
    },
    [stepMatch],
  );

  const previousMatch = useCallback(
    function previousMatch() {
      stepMatch(-1);
    },
    [stepMatch],
  );

  const onFindKeyPress = useCallback(
    function onFindKeyPress(event: NativeSyntheticEvent<TextInputKeyPressEventData>) {
      if (Platform.OS !== "web") return;
      const native = event.nativeEvent as TextInputKeyPressEventData & {
        shiftKey?: boolean;
        isComposing?: boolean;
        keyCode?: number;
      };
      if (native.isComposing === true || native.keyCode === 229) return;
      if (native.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        if (native.shiftKey === true) previousMatch();
        else nextMatch();
      } else if (native.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeFind();
      }
    },
    [closeFind, nextMatch, previousMatch],
  );

  useEffect(() => {
    if (!findOpen) return;
    const timer = setTimeout(() => focusAndSelectInput(findInputRef.current), 0);
    return () => clearTimeout(timer);
  }, [findOpen]);

  const findShortcutsRef = useRef({ findOpen, openFind, closeFind, nextMatch, previousMatch });
  findShortcutsRef.current = { findOpen, openFind, closeFind, nextMatch, previousMatch };
  useEffect(
    () =>
      subscribeFindShortcuts({
        isOpen: () => findShortcutsRef.current.findOpen,
        getRoot: () => screenRef.current,
        onAction: (action) => {
          if (action === "open") findShortcutsRef.current.openFind();
          else if (action === "close") findShortcutsRef.current.closeFind();
          else if (action === "next") findShortcutsRef.current.nextMatch();
          else findShortcutsRef.current.previousMatch();
        },
      }),
    [],
  );

  // The agent the popover asked for: scrolled to once per request, when its
  // card has been laid out, and outlined for as long as the param stands.
  // The card is found by (host, agent), not agent alone: ids repeat across hosts.
  // One card: a legacy link names an agent but no host. It was opened on one host's route, and
  // that host — this screen's own — is the one it means, even if another host has a newer agent
  // with the same id.
  const mountedHostId = props.host.id;
  const focusId = focusedAgentId(props.params);
  const focusRow = rows?.find((row) => isFocused(props.params, row, mountedHostId));
  const focusKey = focusRow === undefined ? null : rowKey(focusRow.serverId, focusRow.agentId);
  const scrollRef = useRef<ScrollView>(null);
  const scrolledTo = useRef<string | null>(null);
  const scrollToFocus = useCallback(
    function scrollToFocus() {
      if (focusKey === null || scrolledTo.current === focusKey) return;
      const y = scrollTracker.getCardY(focusKey);
      if (y === undefined) return;
      scrolledTo.current = focusKey;
      scrollRef.current?.scrollTo({ y: Math.max(0, y - 8), animated: true });
    },
    [focusKey, scrollTracker],
  );
  useEffect(() => {
    if (focusId === null) scrolledTo.current = null;
    scrollToFocus();
  }, [focusId, scrollToFocus]);

  const measureActiveDom = useCallback(function measureActiveDom() {
    const current = activeMatchNodeRef.current;
    if (current === null || current.matchIndex !== activeMatchIndexRef.current) return null;
    return measureMatchInScrollView(scrollRef.current, current.node);
  }, []);

  const applyMatchScroll = useCallback(
    function applyMatchScroll(y: number | null) {
      if (y === null) return;
      clearPendingScrollTimer();
      scrollRef.current?.scrollTo({ y, animated: true });
    },
    [clearPendingScrollTimer],
  );

  const schedulePendingScrollFlush = useCallback(
    function schedulePendingScrollFlush() {
      clearPendingScrollTimer();
      pendingScrollTimerRef.current = setTimeout(() => {
        pendingScrollTimerRef.current = null;
        const y = scrollTracker.flushPending(measureActiveDom);
        if (y !== null) {
          scrollRef.current?.scrollTo({ y, animated: true });
        }
      }, 60);
    },
    [clearPendingScrollTimer, measureActiveDom, scrollTracker],
  );

  const rowSignatures = useMemo(() => {
    if (rows === null) return [];
    return rows.map((row) => {
      const key = rowKey(row.serverId, row.agentId);
      const texts = cardTexts(row, workspaceNames, showHosts);
      const detailMatches = findIndex?.byField.get(findFieldKey(key, "detail"));
      const isActiveCard = activeMatch?.rowKey === key;
      return buildRowLayoutSignature(key, texts, row.entry?.summary.status ?? "none", {
        title: isActiveCard && activeMatch?.field === "title",
        host: isActiveCard && activeMatch?.field === "host",
        subtitle: isActiveCard && activeMatch?.field === "subtitle",
        detail: detailMatches !== undefined && detailMatches.length > 0,
      });
    });
  }, [activeMatch, findIndex, rows, showHosts, workspaceNames]);

  const activeMatchText = useMemo(() => {
    if (activeMatch === null || rows === null) return null;
    const row = rows.find((item) => rowKey(item.serverId, item.agentId) === activeMatch.rowKey);
    if (row === undefined) return null;
    return cardTexts(row, workspaceNames, showHosts)[activeMatch.field] ?? "";
  }, [activeMatch, rows, showHosts, workspaceNames]);

  useEffect(() => {
    const target = !findOpen
      ? null
      : activeMatch !== null && activeMatchText !== null
        ? { match: activeMatch, fieldText: activeMatchText, navTick: findNavTick }
        : { match: null, navTick: findNavTick };
    const result = scrollTracker.syncTarget(target, rowSignatures, props.layout.compact, measureActiveDom);
    if (result.scrollY !== null) {
      applyMatchScroll(result.scrollY);
    } else if (result.awaitingLayout) {
      schedulePendingScrollFlush();
    } else {
      clearPendingScrollTimer();
    }
  }, [
    activeMatch,
    activeMatchText,
    applyMatchScroll,
    clearPendingScrollTimer,
    findNavTick,
    findOpen,
    measureActiveDom,
    props.layout.compact,
    rowSignatures,
    schedulePendingScrollFlush,
    scrollTracker,
  ]);

  useEffect(() => () => clearPendingScrollTimer(), [clearPendingScrollTimer]);

  const onActiveMatchNode = useCallback(function onActiveMatchNode(matchIndex: number, node: unknown) {
    if (node === null) {
      if (activeMatchNodeRef.current?.matchIndex === matchIndex) {
        activeMatchNodeRef.current = null;
      }
      return;
    }
    activeMatchNodeRef.current = { matchIndex, node };
  }, []);

  const onCardPlaced = useCallback(
    function onCardPlaced(key: string, rect: VerticalRect) {
      const y = scrollTracker.recordCardLayout(key, rect, measureActiveDom);
      if (key === focusKey) scrollToFocus();
      applyMatchScroll(y);
    },
    [applyMatchScroll, focusKey, measureActiveDom, scrollToFocus, scrollTracker],
  );

  const onGroupPlaced = useCallback(
    function onGroupPlaced(key: string, group: Exclude<FieldGroup, "card">, y: number) {
      applyMatchScroll(scrollTracker.recordGroupLayout(key, group, y, measureActiveDom));
    },
    [applyMatchScroll, measureActiveDom, scrollTracker],
  );

  const onFieldPlaced = useCallback(
    function onFieldPlaced(key: string, field: FindField, group: FieldGroup, rect: VerticalRect) {
      applyMatchScroll(scrollTracker.recordFieldLayout(key, field, group, rect, measureActiveDom));
    },
    [applyMatchScroll, measureActiveDom, scrollTracker],
  );

  const onFieldTextLayout = useCallback(
    function onFieldTextLayout(key: string, field: FindField, lines: readonly TextLineLayout[]) {
      applyMatchScroll(scrollTracker.recordFieldTextLayout(key, field, lines, measureActiveDom));
    },
    [applyMatchScroll, measureActiveDom, scrollTracker],
  );

  const onScrollViewLayout = useCallback(
    function onScrollViewLayout(event: LayoutChangeEvent) {
      const { width, height } = event.nativeEvent.layout;
      const result = scrollTracker.recordViewportLayout(width, height, measureActiveDom);
      if (result.scrollY !== null) {
        applyMatchScroll(result.scrollY);
      } else if (result.awaitingLayout) {
        schedulePendingScrollFlush();
      }
    },
    [applyMatchScroll, measureActiveDom, schedulePendingScrollFlush, scrollTracker],
  );

  const onScrollContentSizeChange = useCallback(
    function onScrollContentSizeChange(width: number, height: number) {
      applyMatchScroll(scrollTracker.recordContentSizeChange(width, height, measureActiveDom));
    },
    [applyMatchScroll, measureActiveDom, scrollTracker],
  );

  const onUserScroll = useCallback(
    function onUserScroll() {
      clearPendingScrollTimer();
      scrollTracker.markUserScrolled();
    },
    [clearPendingScrollTimer, scrollTracker],
  );

  useEffect(() => subscribeScrollUserIntent(scrollRef.current, onUserScroll), [onUserScroll]);

  // Gone only once the focused agent's own host has answered both reads completely; another
  // host's answer, or a host that is offline, says nothing about it.
  const focusHost = focusedHostId(props.params, mountedHostId);
  const focusGone =
    focusId !== null &&
    rows !== null &&
    focusRow === undefined &&
    focusHost !== null &&
    (waiting.data?.completeHosts.includes(focusHost) ?? false);

  // The agent opens on the host it lives on, which is not always the one this screen is drawn from.
  const openAgent = props.navigation?.openAgent;
  const onOpen = useMemo(
    () =>
      openAgent === undefined
        ? null
        : (row: Row) => openAgent({ agentId: row.agentId, serverId: row.serverId }),
    [openAgent],
  );

  const onSpeak = useCallback(
    async function onSpeak(row: Row) {
      const announcer = replayFor(row, mountedHostId);
      if (announcer === null) {
        toast.show(`Herald is not running on ${row.hostLabel}, so it cannot say this again.`, { variant: "info" });
        return;
      }
      try {
        const ws = row.workspaceId === null ? undefined : workspaceNames[workspaceKey(row.serverId, row.workspaceId)];
        const blocked =
          row.entry !== null
            ? await announcer.speakEntry(row.entry)
            : await announcer.speakText(`${row.title?.trim() || ws || "An agent"} is waiting for you.`);
        if (blocked !== null) toast.show(blocked, { variant: "info" });
      } catch (caught) {
        toast.error(errorText(caught));
      }
    },
    [mountedHostId, toast, workspaceNames],
  );

  const onTest = useCallback(
    async function onTest() {
      const announcer = getAnnouncer();
      if (announcer === null) return;
      setTesting(true);
      try {
        await announcer.speakText(TEST_SENTENCE, { force: true });
      } catch (caught) {
        toast.error(errorText(caught));
      } finally {
        setTesting(false);
      }
    },
    [toast],
  );

  const toggleMute = useCallback(() => {
    setMutedHere(!isMutedHere());
  }, []);

  const platform = speechPlatform();
  let hint: string | null = null;
  if (platform === "mobile") {
    hint = "Phones cannot play audio from a plugin yet, so there is nothing to press here. Herald vibrates instead when that is switched on in Settings › Plugins › Herald.";
  } else if (!canPlaySpeech()) {
    hint = "This browser can neither play audio nor speak, so summaries can only be read here.";
  } else if (platform === "browser") {
    hint = "In a browser tab, tap Test voice once so the page is allowed to speak.";
  }

  const foreground = props.theme.colors.foreground;
  const mutedColor = props.theme.colors.foregroundMuted;
  const count = rows?.length ?? 0;

  return (
    <View ref={screenRef} style={styles.screen}>
      <View style={styles.header}>
        <Icon name="Megaphone" size={18} color={foreground} />
        <Text style={styles.title}>Herald</Text>
        {count > 0 ? <Text style={styles.count}>{count}</Text> : null}
        <View style={styles.spacer} />
        {canPlaySpeech() ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={muted ? "Unmute on this device" : "Mute on this device"}
              onPress={toggleMute}
              hitSlop={TOOL_BUTTON_HIT_SLOP}
              style={styles.toolButton}
            >
              <Icon name={muted ? "VolumeX" : "Volume2"} size={14} color={foreground} />
              {props.layout.compact ? null : (
                <Text style={styles.toolButtonText}>{muted ? "Muted here" : "Mute here"}</Text>
              )}
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Test voice"
              onPress={() => void onTest()}
              disabled={testing}
              hitSlop={TOOL_BUTTON_HIT_SLOP}
              style={styles.toolButton}
            >
              <Icon name="Play" size={14} color={foreground} />
              {props.layout.compact ? null : <Text style={styles.toolButtonText}>Test voice</Text>}
            </Pressable>
          </>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Find in Herald"
          accessibilityState={{ selected: findOpen }}
          onPress={toggleFind}
          hitSlop={TOOL_BUTTON_HIT_SLOP}
          style={[styles.toolButton, findOpen ? styles.toolButtonActive : null]}
        >
          <Icon name="Search" size={14} color={findOpen ? props.theme.colors.accent : foreground} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh"
          onPress={() => void waiting.refetch()}
          hitSlop={TOOL_BUTTON_HIT_SLOP}
          style={styles.toolButton}
        >
          <Icon name="RefreshCw" size={14} color={foreground} />
        </Pressable>
        {openSettingsScreen === null ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Herald settings"
            onPress={() => openSettingsScreen?.("herald")}
            hitSlop={TOOL_BUTTON_HIT_SLOP}
            style={styles.toolButton}
          >
            <Icon name="Settings" size={14} color={foreground} />
          </Pressable>
        )}
      </View>
      {findOpen ? (
        <View style={styles.findBar} accessibilityLabel="Find">
          <View style={[styles.findField, findFocused ? styles.findFieldFocused : null]}>
            <Icon name="Search" size={14} color={mutedColor} />
            <TextInput
              ref={findInputRef}
              value={findQuery}
              onChangeText={onFindQueryChange}
              onFocus={() => setFindFocused(true)}
              onBlur={() => setFindFocused(false)}
              {...(Platform.OS === "web"
                ? { onKeyPress: onFindKeyPress }
                : { onSubmitEditing: nextMatch, submitBehavior: "submit" as const })}
              placeholder="Find in Herald…"
              placeholderTextColor={mutedColor}
              accessibilityLabel="Find in Herald"
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
              selectTextOnFocus
              returnKeyType="search"
              style={styles.findInput}
            />
            {findStatus !== "" ? (
              <Text
                style={[
                  styles.findStatus,
                  findQuery.trim() !== "" && matchTotal === 0 ? styles.findStatusEmpty : null,
                ]}
                accessibilityLiveRegion="polite"
              >
                {findStatus}
              </Text>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Previous match"
            disabled={!canNavigateMatches}
            onPress={previousMatch}
            style={[styles.findButton, !canNavigateMatches ? styles.findButtonDisabled : null]}
          >
            <Icon name="ArrowUp" size={14} color={foreground} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Next match"
            disabled={!canNavigateMatches}
            onPress={nextMatch}
            style={[styles.findButton, !canNavigateMatches ? styles.findButtonDisabled : null]}
          >
            <Icon name="ArrowDown" size={14} color={foreground} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close Find"
            onPress={closeFind}
            style={styles.findButton}
          >
            <Icon name="X" size={14} color={foreground} />
          </Pressable>
        </View>
      ) : null}
      {hint === null ? null : <Text style={styles.hint}>{hint}</Text>}
      {focusGone ? <Text style={styles.hint}>That agent is no longer waiting for you.</Text> : null}
      {error === null ? null : (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{error}</Text>
        </View>
      )}
      {failures.map((failure) => (
        <View key={`${failure.serverId}:${failure.kind}`} style={styles.banner}>
          <Text style={styles.bannerText}>
            Could not read {failure.label}: {failure.message}
          </Text>
        </View>
      ))}
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={styles.list}
        onLayout={onScrollViewLayout}
        onContentSizeChange={onScrollContentSizeChange}
        onScrollBeginDrag={onUserScroll}
      >
        {loading ? (
          <View style={styles.empty}>
            <ActivityIndicator color={props.theme.colors.foregroundMuted} />
          </View>
        ) : rows === null ? null : rows.length === 0 && !definitive ? (
          <View style={styles.empty}>
            <Text style={styles.emptyTitle}>Could not check everything</Text>
            <Text style={styles.emptyText}>Something did not answer, so this may not be the whole picture. See above.</Text>
          </View>
        ) : rows.length === 0 ? (
          <View style={styles.empty}>
            <Text style={styles.emptyTitle}>Nothing needs you right now</Text>
            <Text style={styles.emptyText}>
              When an agent asks a question, pauses for permission, or finishes, it shows up here with a
              one-sentence summary.
            </Text>
          </View>
        ) : (
          rows.map((row) => {
            const key = rowKey(row.serverId, row.agentId);
            return (
              <RowCard
                key={key}
                row={row}
                workspaceNames={workspaceNames}
                focused={key === focusKey}
                activeMatched={activeMatch?.rowKey === key}
                activeMatchField={activeMatch?.rowKey === key ? activeMatch.field : null}
                findIndex={findIndex}
                activeMatchIndex={activeMatchIndex}
                props={props}
                styles={styles}
                showHost={showHosts}
                canSpeakHere={replayFor(row, mountedHostId) !== null}
                onOpen={onOpen}
                onSpeak={onSpeak}
                onCardPlaced={onCardPlaced}
                onGroupPlaced={onGroupPlaced}
                onFieldPlaced={onFieldPlaced}
                onFieldTextLayout={onFieldTextLayout}
                onActiveMatchNode={onActiveMatchNode}
              />
            );
          })
        )}
      </ScrollView>
    </View>
  );
}
