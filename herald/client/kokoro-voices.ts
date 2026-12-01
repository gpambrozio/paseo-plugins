/**
 * Client-side state for local `kokoro` (`kokoro-cli`) availability and voice
 * enumeration on the daemon.
 *
 * Opening Herald Settings only probes whether the `kokoro` executable exists
 * (`includeVoices: false`), leaving voice enumeration (`kokoro voices --json`)
 * until `kokoro` is selected or explicitly requested. Otherwise an unused
 * `kokoro-cli` install without prior `kokoro setup` triggers a ~121 MB model
 * download merely from visiting Settings.
 *
 * Async **function expressions**, never async arrows, anywhere in this file —
 * Hermes evaluates an async arrow in an eval'd bundle to `undefined`.
 */
import type { SpeechVoice, SpeechVoicesResult } from "../shared/herald";
import type { SpeechEngine } from "../shared/settings";

export interface KokoroVoiceState {
  available: boolean | null;
  phase: "idle" | "loading" | "ready" | "error";
  voices: SpeechVoice[];
  error: string | null;
}

export type DaemonVoicesFetcher = (input: {
  engine: "say" | "kokoro";
  includeVoices: boolean;
}) => Promise<SpeechVoicesResult>;

export interface KokoroVoiceController {
  getState(): KokoroVoiceState;
  subscribe(listener: (state: KokoroVoiceState) => void): () => void;
  probeAvailability(fetchVoices: DaemonVoicesFetcher): Promise<KokoroVoiceState>;
  syncEngine(engine: SpeechEngine | null, fetchVoices: DaemonVoicesFetcher): Promise<KokoroVoiceState>;
  requestVoices(fetchVoices: DaemonVoicesFetcher): Promise<KokoroVoiceState>;
}

const INITIAL_STATE: KokoroVoiceState = {
  available: null,
  phase: "idle",
  voices: [],
  error: null,
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createKokoroVoiceController(): KokoroVoiceController {
  let state: KokoroVoiceState = { ...INITIAL_STATE, voices: [] };
  let inFlightProbe: Promise<KokoroVoiceState> | null = null;
  let inFlightVoices: Promise<KokoroVoiceState> | null = null;
  const listeners = new Set<(next: KokoroVoiceState) => void>();

  function setState(next: KokoroVoiceState): KokoroVoiceState {
    state = next;
    listeners.forEach((listener) => listener(state));
    return state;
  }

  function probeAvailability(fetchVoices: DaemonVoicesFetcher): Promise<KokoroVoiceState> {
    if (inFlightProbe !== null) return inFlightProbe;
    const runProbe = async function runProbe(): Promise<KokoroVoiceState> {
      try {
        const result = await fetchVoices({ engine: "kokoro", includeVoices: false });
        if (!result.available) {
          return setState({ available: false, phase: "idle", voices: [], error: null });
        }
        if (result.error !== undefined && result.error !== "") {
          return setState({ available: true, phase: "error", voices: [], error: result.error });
        }
        return setState({ ...state, available: true });
      } catch (caught: unknown) {
        if (state.phase === "idle") {
          return setState({ ...state, phase: "error", error: errorText(caught) });
        }
        return state;
      } finally {
        inFlightProbe = null;
      }
    };
    inFlightProbe = runProbe();
    return inFlightProbe;
  }

  function requestVoices(fetchVoices: DaemonVoicesFetcher): Promise<KokoroVoiceState> {
    if (inFlightVoices !== null) return inFlightVoices;
    const runLoad = async function runLoad(): Promise<KokoroVoiceState> {
      setState({ ...state, phase: "loading", error: null });
      try {
        const result = await fetchVoices({ engine: "kokoro", includeVoices: true });
        if (!result.available) {
          return setState({ available: false, phase: "idle", voices: [], error: null });
        }
        if (result.error !== undefined && result.error !== "") {
          return setState({ available: true, phase: "error", voices: [], error: result.error });
        }
        return setState({ available: true, phase: "ready", voices: result.voices, error: null });
      } catch (caught: unknown) {
        return setState({
          available: state.available,
          phase: "error",
          voices: [],
          error: errorText(caught),
        });
      } finally {
        inFlightVoices = null;
      }
    };
    inFlightVoices = runLoad();
    return inFlightVoices;
  }

  function syncEngine(engine: SpeechEngine | null, fetchVoices: DaemonVoicesFetcher): Promise<KokoroVoiceState> {
    if (engine !== "kokoro" || state.available !== true || state.phase !== "idle") {
      return Promise.resolve(state);
    }
    return requestVoices(fetchVoices);
  }

  return {
    getState() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    probeAvailability,
    syncEngine,
    requestVoices,
  };
}

export const kokoroVoices = createKokoroVoiceController();

export function kokoroSourceLabel(state: KokoroVoiceState): string {
  return state.available === false ? "Local Kokoro (kokoro) — not installed" : "Local Kokoro (kokoro)";
}

export function kokoroVoiceHint(state: KokoroVoiceState): string {
  if (state.available === false) {
    return "Install `kokoro-cli` on the daemon (`uv tool install kokoro-cli` or `pipx install kokoro-cli`) and run `kokoro setup`.";
  }
  if (state.phase === "loading") {
    return "Loading Kokoro voices from the daemon…";
  }
  if (state.phase === "error") {
    return "Could not load Kokoro voices. Run `kokoro setup` on the daemon to download the voice model (~121 MB), then reload voices below.";
  }
  return "Local neural TTS via `kokoro-cli` on the daemon (`kokoro setup` downloads the voice model once).";
}

export function kokoroVoicePickerDisabled(state: KokoroVoiceState): boolean {
  return state.available !== true || state.phase !== "ready";
}

/**
 * Runs the daemon voice checks performed when visiting Herald Settings:
 * loads macOS `say` voices, probes `kokoro` binary availability without
 * invoking `kokoro`, and loads Kokoro voices only when `kokoro` is selected.
 */
export const visitSettingsDaemonVoices = async function visitSettingsDaemonVoices(
  controller: KokoroVoiceController,
  selectedEngine: SpeechEngine | null,
  fetchVoices: DaemonVoicesFetcher,
): Promise<{ say: SpeechVoicesResult; kokoro: KokoroVoiceState }> {
  const [say] = await Promise.all([
    fetchVoices({ engine: "say", includeVoices: true }).catch((caught: unknown): SpeechVoicesResult => {
      console.warn("[herald] could not list say voices", caught);
      return { available: false, voices: [] };
    }),
    controller.probeAvailability(fetchVoices),
  ]);
  const kokoro = await controller.syncEngine(selectedEngine, fetchVoices);
  return { say, kokoro };
};
