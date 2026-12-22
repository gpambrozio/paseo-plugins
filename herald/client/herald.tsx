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
import { Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";

import { getAnnouncer, isMutedHere, setMutedHere, speechText } from "./announcer";
import { heraldHosts, type HeraldReplay } from "./hosts";
import {
  lookOf,
  relativeTime,
  rowKey,
  rowSubtitle,
  rowTitle,
  toneColor,
  withAlpha,
  workspaceKey,
  type Row,
} from "./rows";
import { focusedAgentId, focusedHostId, isFocused } from "./screen";
import { useWaiting, useWaitingNudges } from "./waiting";
import { canPlaySpeech, speechPlatform } from "./web";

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

/** Why a row has no summary: Herald's state on its host decides what is worth saying. */
function noSummaryText(row: Row): string {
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
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: separator,
      },
      toolButtonText: { color: colors.foreground, fontSize: 13 },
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
      cardTitle: { color: colors.foreground, fontSize: 15, fontWeight: "600" as const, flexShrink: 1 },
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
  title: string;
  /** The agent the screen was opened on, from the sidebar popover. */
  focused: boolean;
  props: PluginScreenProps;
  styles: Styles;
  /** Name the row's host: more than one is connected. */
  showHost: boolean;
  /** Whether an announcer runs on the row's host to say it again. */
  canSpeakHere: boolean;
  onOpen: ((row: Row) => void) | null;
  onSpeak: (row: Row) => void;
  /** Where the card sits in the list, so the screen can scroll a focused one into view. */
  onPlaced: (key: string, y: number) => void;
}

/**
 * The whole card opens the session; the speaker right after the title says
 * the sentence again — beside the title, not at the card's edge, so it is seen. Nested pressables: the speaker takes the touch
 * and the card does not also open.
 */
function RowCard({ row, title, focused, props, styles, showHost, canSpeakHere, onOpen, onSpeak, onPlaced }: RowCardProps) {
  const look = lookOf(row.reason);
  const color = toneColor(props.theme, look.tone);
  const muted = props.theme.colors.foregroundMuted;
  const entry = row.entry;
  const subtitle = rowSubtitle(row);
  const spoken = entry === null ? null : speechText(entry);
  // Hidden outright where nothing can play it, rather than offered and failing.
  const canSpeakRow = canPlaySpeech() && canSpeakHere && (entry === null || spoken !== null);

  let summaryNode: ReactElement | null;
  if (entry === null) {
    summaryNode = null;
  } else if (entry.summary.status === "pending") {
    summaryNode = (
      <View style={styles.pending}>
        <ActivityIndicator size="small" color={muted} />
        <Text style={styles.pendingText}>Writing the summary…</Text>
      </View>
    );
  } else if (entry.summary.status === "ready") {
    summaryNode = <Text style={styles.summary}>{entry.summary.text}</Text>;
  } else if (entry.summary.status === "failed") {
    summaryNode = (
      <View style={{ gap: 2 }}>
        <Text style={styles.summaryMuted}>{entry.summary.fallback}</Text>
        <Text style={styles.cardMeta}>Summary failed: {entry.summary.error}</Text>
      </View>
    );
  } else {
    summaryNode = <Text style={styles.cardMeta}>Not announced: this kind of event is switched off in settings.</Text>;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open ${title}${showHost ? ` on ${row.hostLabel}` : ""}`}
      disabled={onOpen === null}
      onPress={onOpen === null ? undefined : () => onOpen(row)}
      onLayout={(event) => onPlaced(rowKey(row.serverId, row.agentId), event.nativeEvent.layout.y)}
      style={({ pressed }) => [
        styles.card,
        focused ? styles.cardFocused : null,
        pressed ? styles.cardPressed : null,
      ]}
    >
      <View style={styles.cardTop}>
        <View style={[styles.reasonPill, { backgroundColor: withAlpha(color, "22") }]}>
          <Icon name={look.icon} size={13} color={color} />
          <Text style={[styles.reasonText, { color }]}>{look.label}</Text>
        </View>
        <Text style={styles.cardTitle} numberOfLines={1}>
          {title}
        </Text>
        {showHost ? (
          <View style={styles.hostPill}>
            <Text style={styles.hostText} numberOfLines={1}>
              {row.hostLabel}
            </Text>
          </View>
        ) : null}
        {canSpeakRow ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Speak the summary for ${title}`}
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
      {subtitle === null ? null : (
        <Text style={styles.cardMeta} numberOfLines={1}>
          {subtitle}
        </Text>
      )}
      {entry === null ? (
        <View style={{ gap: 2 }}>
          <Text style={styles.headline}>{look.label === "Needs you" ? "Waiting for you." : `${look.label}.`}</Text>
          <Text style={styles.detail}>
            {noSummaryText(row)}
          </Text>
        </View>
      ) : (
        <View style={{ gap: 2 }}>
          <Text style={styles.headline}>{entry.headline}</Text>
          {entry.detail === null ? null : (
            <Text style={styles.detail} numberOfLines={4}>
              {entry.detail}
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
  const loading = waiting.error === null && (waiting.data === undefined || (waiting.data.loading && waiting.data.rows.length === 0));
  const workspaceNames = useMemo(() => waiting.data?.workspaceNames ?? {}, [waiting.data]);
  const error = waiting.error === null ? null : errorText(waiting.error);
  const failures = waiting.data?.failures ?? [];
  const showHosts = (waiting.data?.hostCount ?? 1) > 1;
  // The one shared flag, so a second mounted screen follows this one's button and the reverse.
  const muted = useSyncExternalStore(heraldHosts.subscribeMute, isMutedHere, isMutedHere);
  const [testing, setTesting] = useState(false);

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
  const placed = useRef(new Map<string, number>());
  const scrolledTo = useRef<string | null>(null);
  const scrollToFocus = useCallback(
    function scrollToFocus() {
      if (focusKey === null || scrolledTo.current === focusKey) return;
      const y = placed.current.get(focusKey);
      if (y === undefined) return;
      scrolledTo.current = focusKey;
      scrollRef.current?.scrollTo({ y: Math.max(0, y - 8), animated: true });
    },
    [focusKey],
  );
  useEffect(() => {
    if (focusId === null) scrolledTo.current = null;
    scrollToFocus();
  }, [focusId, scrollToFocus]);
  const onPlaced = useCallback(
    function onPlaced(key: string, y: number) {
      placed.current.set(key, y);
      if (key === focusKey) scrollToFocus();
    },
    [focusKey, scrollToFocus],
  );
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
        const blocked =
          row.entry !== null
            ? await announcer.speakEntry(row.entry)
            : await announcer.speakText(
                `${row.title?.trim() || workspaceNames[workspaceKey(row.serverId, row.workspaceId ?? "")] || "An agent"} is waiting for you.`,
              );
        if (blocked !== null) toast.show(blocked, { variant: "info" });
      } catch (caught) {
        toast.error(errorText(caught));
      }
    },
    [toast, workspaceNames, mountedHostId],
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
  const count = rows?.length ?? 0;

  return (
    <View style={styles.screen}>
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
              style={styles.toolButton}
            >
              <Icon name="Play" size={14} color={foreground} />
              {props.layout.compact ? null : <Text style={styles.toolButtonText}>Test voice</Text>}
            </Pressable>
          </>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh"
          onPress={() => void waiting.refetch()}
          style={styles.toolButton}
        >
          <Icon name="RefreshCw" size={14} color={foreground} />
        </Pressable>
        {openSettingsScreen === null ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Herald settings"
            onPress={() => openSettingsScreen?.("herald")}
            style={styles.toolButton}
          >
            <Icon name="Settings" size={14} color={foreground} />
          </Pressable>
        )}
      </View>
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
      <ScrollView ref={scrollRef} contentContainerStyle={styles.list}>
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
          rows.map((row) => (
            <RowCard
              key={rowKey(row.serverId, row.agentId)}
              row={row}
              title={rowTitle(row, workspaceNames)}
              focused={rowKey(row.serverId, row.agentId) === focusKey}
              props={props}
              styles={styles}
              showHost={showHosts}
              canSpeakHere={replayFor(row, mountedHostId) !== null}
              onOpen={onOpen}
              onSpeak={onSpeak}
              onPlaced={onPlaced}
            />
          ))
        )}
      </ScrollView>
    </View>
  );
}
