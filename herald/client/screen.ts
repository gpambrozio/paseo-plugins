/**
 * The Herald screen's id and its one param. Pure.
 *
 * The id is the sidebar item's too, and is not a free choice: Settings ›
 * Sidebar keys its ordering and hidden state on the item id, and a saved
 * `/plugin/herald/sidebar/herald` link resolves to the screen of the same id,
 * so renaming either loses both.
 */
import type { PluginOpenScreenInput, PluginScreenParams } from "@getpaseo/plugin/client";

export const HERALD_SCREEN_ID = "herald";
export const HERALD_TITLE = "Herald";

/**
 * The screen param naming the agent to bring into view, set by the sidebar
 * popover. A param rather than component state so it lives in the screen's URL.
 */
export const AGENT_PARAM = "agent";

/**
 * The screen param naming the host that agent lives on. Agent ids repeat across hosts, so an
 * agent alone is ambiguous once the panel lists more than one. Absent in a link saved before the
 * panel spanned hosts; it belongs to the host whose route the screen was opened on.
 */
export const HOST_PARAM = "host";

/** The agent the screen's params ask it to focus, or null. */
export function focusedAgentId(params: PluginScreenParams): string | null {
  const value = params[AGENT_PARAM];
  return value === undefined || value === "" ? null : value;
}

/** The host the screen's params name for the focused agent, or null when they name none. */
export function focusedServerId(params: PluginScreenParams): string | null {
  const value = params[HOST_PARAM];
  return value === undefined || value === "" ? null : value;
}

/**
 * The host the focused agent lives on: the one the params name, or — for a link saved before the
 * panel spanned hosts, which names no host — the host whose route the screen was opened on
 * (`mountedHostId`). Null when the params focus nothing.
 */
export function focusedHostId(params: PluginScreenParams, mountedHostId: string): string | null {
  if (focusedAgentId(params) === null) return null;
  return focusedServerId(params) ?? mountedHostId;
}

/**
 * Whether `row` is the agent the params ask for: same agent, and same host — the one the params
 * name, or the screen's own host when they name none.
 */
export function isFocused(
  params: PluginScreenParams,
  row: { serverId: string; agentId: string },
  mountedHostId: string,
): boolean {
  const agentId = focusedAgentId(params);
  if (agentId === null || row.agentId !== agentId) return false;
  return row.serverId === focusedHostId(params, mountedHostId);
}

/**
 * Opens the Herald screen, focused on `agentId` (on `serverId`, when known) when one is given.
 * A host without an agent focuses nothing, so it is not written.
 */
export function heraldScreenInput(
  agentId: string | null = null,
  serverId: string | null = null,
): PluginOpenScreenInput {
  if (agentId === null) return { screenId: HERALD_SCREEN_ID, params: {} };
  return {
    screenId: HERALD_SCREEN_ID,
    params: serverId === null ? { [AGENT_PARAM]: agentId } : { [AGENT_PARAM]: agentId, [HOST_PARAM]: serverId },
  };
}
