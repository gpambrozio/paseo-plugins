
import type { PluginServerContext } from "@getpaseo/plugin/server";

import { sweepHelpers } from "./server/cleanup";
import { readHeraldConfig, writeHeraldConfig } from "./server/config";
import { dataPath, migrateLegacyData } from "./server/data-dir";
import { registerHooks } from "./server/hooks";
import { kokoroAvailable, readKokoroVoices, renderWithKokoro } from "./server/kokoro";
import { Liveness } from "./server/liveness";
import { ProviderHealthTracker } from "./server/provider-health";
import { listSayVoices, renderWithSay, sayAvailable } from "./server/say";
import { AttentionStore } from "./server/store";
import { summarize } from "./server/summarize";
import { listAttention, listSpeechVoices, readConfig, renderSpeech, writeConfig } from "./shared/herald";
import { speechSettings } from "./shared/settings";

/**
 * How long after load the leftover summary helpers are swept.
 *
 * This plugin is loaded *by* the daemon, and the sweep talks to that daemon
 * through the `paseo` CLI, which needs it to be listening. A sweep that ran the
 * moment this module was evaluated would meet a daemon still starting and give
 * up for the life of the process, so it waits.
 */
const SWEEP_DELAY_MS = 30_000;

export default function contribute(server: PluginServerContext) {
  migrateLegacyData(["config.json", "attention.json"]);
  const store = new AttentionStore(dataPath("attention.json"));
  // Not awaited, because a contribution registers its handlers synchronously —
  // it returns a cleanup, not a promise. Events therefore arrive *during* this
  // read, so the store merges rather than overwrites: see `touched` there.
  void store.load().catch((error: unknown) => {
    console.error("[herald] could not load saved entries:", error);
  });

  // Hooks hear an agent move on; they do not hear a session close. The list
  // asks the daemon about each entry's agent before handing it out.
  const liveness = new Liveness();
  const health = new ProviderHealthTracker();
  server.handle(listAttention, async (_input, { paseo }) => ({ entries: await liveness.visible(store, paseo) }));
  server.handle(readConfig, () => readHeraldConfig());
  server.handle(writeConfig, async (config) => {
    const saved = await writeHeraldConfig(config);
    health.reset();
    return saved;
  });

  // The daemon renders speech with `say` (macOS) or `kokoro` (local neural TTS);
  // the app plays the bytes. Unavailable: the client falls back to the browser voice.
  server.handle(listSpeechVoices, async ({ engine, includeVoices }) => {
    if (engine === "kokoro") {
      return readKokoroVoices({ includeVoices });
    }
    const available = await sayAvailable();
    if (!available || !includeVoices) return { available, voices: [] };
    try {
      return { available: true, voices: await listSayVoices() };
    } catch (error) {
      return {
        available: true,
        voices: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
  server.handle(renderSpeech, async ({ engine, text, voice, rate }) => {
    if (engine === "kokoro") {
      if (!(await kokoroAvailable())) throw new Error("`kokoro` is not installed on the daemon.");
      return renderWithKokoro(text, { voice, rate });
    }
    if (!(await sayAvailable())) throw new Error("The daemon is not a Mac, so `say` is not available.");
    return renderWithSay(text, { voice, rate });
  });

  // Storage lives on the host; registering the definition is what makes the
  // client's `useSettings` reads and writes valid for this installation.
  server.registerSettings(speechSettings);

  // Shared with the sweep below, which must not delete a helper still writing.
  const liveHelpers = new Set<string>();
  const unregisterHooks = registerHooks(server, {
    store,
    readConfig: readHeraldConfig,
    summarize,
    health,
    liveHelpers,
  });

  // Each helper is deleted as its summary lands. This is for the ones no id
  // survived for: everything from before the plugin did that, and whatever a
  // reload or a stopped daemon orphaned mid-summary.
  const sweep = setTimeout(() => {
    void readHeraldConfig()
      .then(async (config) => {
        if (!config.cleanup.deleteHelpers) return;
        const { deleted, failed } = await sweepHelpers({ keep: liveHelpers });
        if (deleted > 0 || failed > 0) {
          console.log(`[herald] deleted ${deleted} leftover summary helpers, ${failed} failed`);
        }
      })
      .catch((error: unknown) => {
        console.error("[herald] could not delete leftover summary helpers:", error);
      });
  }, SWEEP_DELAY_MS);
  sweep.unref();

  return async () => {
    clearTimeout(sweep);
    unregisterHooks();
    await store.flush();
  };
}
