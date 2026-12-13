import type { PluginClientContext } from "@getpaseo/plugin/client";

import { startAnnouncer } from "./client/announcer";
import { heraldHosts, instanceFor } from "./client/hosts";
import { HeraldScreen, bindSettingsOpener } from "./client/herald";
import { HERALD_SCREEN_ID, HERALD_TITLE, heraldScreenInput } from "./client/screen";
import { HeraldSettingsScreen } from "./client/settings-screen";
import { HeraldSidebarItem } from "./client/sidebar";
import { HeraldTimelineCard } from "./client/timeline-card";
import { HERALD_CARD_KIND, HERALD_CARD_VERSION, HeraldCardSchema } from "./shared/timeline";

export default function contribute(client: PluginClientContext) {
  // Runs for as long as this client is connected, panel open or not; it is
  // what speaks. Everything below is how the user sees and tunes it.
  const announcer = startAnnouncer(client);
  let unregister: (() => void) | null = null;
  try {
    // The screen and the sidebar row share the id the 0.10 sidebar item had, so
    // Settings › Sidebar keeps the row's place and a saved
    // `/plugin/herald/sidebar/herald` link still opens the screen.
    client.addScreen({ id: HERALD_SCREEN_ID, title: HERALD_TITLE, Component: HeraldScreen });
    client.addSidebarHeaderItem({ id: HERALD_SCREEN_ID, title: HERALD_TITLE, Component: HeraldSidebarItem });
    // The screen's own settings button. A screen is given no way to open a
    // settings screen, so the capability is lent to it from here.
    bindSettingsOpener((id) => {
      client.openSettings(id);
    });
    // Draws the rows `server/card.ts` appends. The kind/version pair has to
    // match what the daemon wrote, which is why both sides import it.
    client.addTimelineRenderer({
      kind: HERALD_CARD_KIND,
      version: HERALD_CARD_VERSION,
      schema: HeraldCardSchema,
      Component: HeraldTimelineCard,
    });
    client.addSettingsScreen({
      id: "herald",
      title: "Herald",
      icon: "Megaphone",
      Component: HeraldSettingsScreen,
    });
    client.addCommandCenterItem({
      id: "open-herald",
      title: "Open Herald",
      icon: "Megaphone",
      keywords: ["herald", "attention", "waiting", "needs you", "speak", "voice"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen(heraldScreenInput());
      },
    });
    client.addCommandCenterItem({
      id: "herald-settings",
      title: "Herald settings",
      icon: "Settings",
      keywords: ["herald", "voice", "speech", "announce", "summary model"],
      context: "global",
      onSelect({ openSettings }) {
        openSettings("herald");
      },
    });
    // Last, after everything above that can throw: a contribution that throws never returns its
    // cleanup, so a registration made first would be left behind with nothing able to remove it.
    // Paseo evaluates this bundle once per connected host; the registry is how the panel, drawn
    // from one of them, reaches the others (see `client/hosts.ts`).
    unregister = heraldHosts.register(instanceFor(client, announcer));
  } catch (error) {
    bindSettingsOpener(null);
    announcer.stop();
    throw error;
  }

  return () => {
    bindSettingsOpener(null);
    unregister?.();
    announcer.stop();
  };
}
