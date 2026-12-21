import type { PluginButtonContentProps, PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";

import { SkillBrowser } from "./browser";

/** Which Skills tab the popover's open button leads to: the pill's own agent's. */
export type SkillsTabTarget = { workspaceId: string; agentId: string };

// Edge padding around the popover's content; rows keep their own gap.
const PADDING = 12;

/**
 * The composer pill's popover: the Skills tab's own browser, drawn inside the
 * surface Paseo anchors to the pill, under a header whose button opens the tab.
 *
 * Content props carry no `openPanel` — only the client context has it — so the
 * pill hands in the one call the header needs. Built once per client entry, not
 * per pill: the target arrives in the props.
 *
 * Plain content — header (title + Open Tab) + skill list. The popover Frame
 * (in browser.tsx) owns the sheet-aware SDK ScrollView with edge padding, so
 * swipes scroll the list instead of being captured by the host bottom sheet.
 * No wrapper flex column, no nested ScrollView.
 */
export function createSkillsPopover(openTab: (target: SkillsTabTarget) => void) {
  return function SkillsPopover(props: PluginButtonContentProps) {
    // The union also covers header buttons; a composer pill is always an agent's.
    if (props.context !== "agent") return null;
    return (
      <SkillsPopoverBody
        theme={props.theme}
        compact={props.layout.compact}
        target={{ workspaceId: props.workspaceId, agentId: props.agentId }}
        close={props.close}
        openTab={openTab}
      />
    );
  };
}

function SkillsPopoverBody({
  theme,
  compact,
  target,
  close,
  openTab,
}: {
  theme: PluginHostProps["theme"];
  compact: boolean;
  target: SkillsTabTarget;
  close: () => void;
  openTab: (target: SkillsTabTarget) => void;
}) {
  const { workspaceId, agentId } = target;
  const styles = useMemo(
    () => ({
      header: {
        flexDirection: "row" as const,
        flexWrap: "nowrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        marginBottom: PADDING,
      },
      title: { color: theme.colors.foreground, fontSize: 15, flexShrink: 1 },
      open: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        backgroundColor: theme.colors.accent,
        borderRadius: 8,
        paddingHorizontal: 8,
        paddingVertical: 7,
        marginLeft: "auto" as const,
      },
      openLabel: { color: theme.colors.accentForeground, fontSize: 13 },
      search: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.foregroundMuted,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 8,
        marginBottom: PADDING,
      },
    }),
    [theme],
  );

  const handleOpenTab = useCallback(() => {
    openTab({ workspaceId, agentId });
    close();
  }, [openTab, close, workspaceId, agentId]);

  const [search, setSearch] = useState("");

  const isDesktop = Platform.OS !== "ios" && Platform.OS !== "android";

  return (
    <View style={isDesktop ? { flex: 1 } : null}>
      <View style={{ padding: PADDING }}>
        <View style={styles.header}>
          {/* A compact layout presents this as a sheet the host already titles. */}
          {compact ? null : <Text style={styles.title}>Skills</Text>}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open the Skills tab"
            hitSlop={8}
            style={styles.open}
            onPress={handleOpenTab}
          >
            <Text style={styles.openLabel}>Open tab</Text>
            <Icon name="Maximize2" size={13} color={theme.colors.accentForeground} />
          </Pressable>
        </View>
        <TextInput
          style={styles.search}
          value={search}
          onChangeText={setSearch}
          placeholder="Search skills"
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCorrect={false}
          autoCapitalize="none"
        />
      </View>
      {/* The composer under this popover is already the agent's, so a successful
          invoke only has to get out of the way of the turn it started. */}
      <SkillBrowser
        theme={theme}
        frame="popover"
        padding={PADDING}
        agentId={agentId}
        onInvoked={close}
        search={search}
        onSearchChange={setSearch}
      />
    </View>
  );
}
