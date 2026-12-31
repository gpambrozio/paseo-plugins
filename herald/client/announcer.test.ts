import type { PluginClientContext } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { listSpeechVoices, renderSpeech } from "../shared/herald";
import { DEFAULT_SPEECH } from "../shared/settings";

const web = vi.hoisted(function makeWeb() {
  return {
    canPlayAudio: vi.fn(() => true),
    canSpeak: vi.fn(() => true),
    playAudio: vi.fn(async function playAudio() {}),
    primeSpeech: vi.fn(),
    speak: vi.fn(async function speak() {}),
    speechPlatform: vi.fn(() => "desktop"),
    stopAudio: vi.fn(),
    stopSpeaking: vi.fn(),
    vibrate: vi.fn(),
  };
});

vi.mock("./web", () => web);

import { startAnnouncer, setMutedHere, type Announcer } from "./announcer";

interface Deferred {
  resolve(value: { mimeType: string; base64: string }): void;
  reject(error: unknown): void;
}

/** A client whose `renderSpeech` answers when the test says so; every other RPC fails, so settings default. */
function fakeClient() {
  const renders: Deferred[] = [];
  const client = {
    rpc(definition: unknown) {
      if (definition === renderSpeech) {
        return new Promise(function render(resolve, reject) {
          renders.push({ resolve, reject });
        });
      }
      return Promise.reject(new Error("not in this test"));
    },
    // An observation that never answers: the announcer only needs the call to be made.
    paseo: { agents: { list: () => new Promise(() => undefined), subscribe: () => () => undefined } },
  } as unknown as PluginClientContext;
  return { client, renders };
}

let announcer: Announcer | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  Object.values(web).forEach((fn) => fn.mockClear());
  setMutedHere(false);
});

afterEach(() => {
  announcer?.stop();
  announcer = null;
  setMutedHere(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const AUDIO = { mimeType: "audio/wav", base64: "AAAA" };

describe("the announcer's mute and unload checks", () => {
  it("plays a rendered sentence when nothing has changed", async function () {
    const { client, renders } = fakeClient();
    announcer = startAnnouncer(client);
    const done = announcer.speakEntry({ summary: { status: "ready", text: "Hi.", model: "m" } } as never);
    await vi.advanceTimersByTimeAsync(0);
    renders[0]?.resolve(AUDIO);
    await done;
    expect(web.playAudio).toHaveBeenCalledTimes(1);
  });

  it("does not play a sentence whose render finished after the user muted", async function () {
    const { client, renders } = fakeClient();
    announcer = startAnnouncer(client);
    const done = announcer.speakEntry({ summary: { status: "ready", text: "Hi.", model: "m" } } as never);
    await vi.advanceTimersByTimeAsync(0);
    setMutedHere(true);
    renders[0]?.resolve(AUDIO);
    await done;
    expect(web.playAudio).not.toHaveBeenCalled();
    expect(web.speak).not.toHaveBeenCalled();
  });

  it("does not fall back to the browser voice when the render fails after muting", async function () {
    const { client, renders } = fakeClient();
    announcer = startAnnouncer(client);
    const done = announcer.speakEntry({ summary: { status: "ready", text: "Hi.", model: "m" } } as never);
    await vi.advanceTimersByTimeAsync(0);
    setMutedHere(true);
    renders[0]?.reject(new Error("render failed"));
    await done;
    expect(web.speak).not.toHaveBeenCalled();
  });

  it("does not fall back to the browser voice when the render fails after the client unloaded", async function () {
    const { client, renders } = fakeClient();
    announcer = startAnnouncer(client);
    const done = announcer.speakEntry({ summary: { status: "ready", text: "Hi.", model: "m" } } as never);
    await vi.advanceTimersByTimeAsync(0);
    announcer.stop();
    renders[0]?.reject(new Error("the client is gone"));
    await done;
    expect(web.speak).not.toHaveBeenCalled();
    expect(web.playAudio).not.toHaveBeenCalled();
  });

  it("falls back to the browser voice when the render fails and nothing else changed", async function () {
    const { client, renders } = fakeClient();
    announcer = startAnnouncer(client);
    const done = announcer.speakEntry({ summary: { status: "ready", text: "Hi.", model: "m" } } as never);
    await vi.advanceTimersByTimeAsync(0);
    renders[0]?.reject(new Error("render failed"));
    await done;
    expect(web.speak).toHaveBeenCalledTimes(1);
  });

  it("lets Test voice speak while muted, since that is how the voice is checked", async function () {
    const { client, renders } = fakeClient();
    announcer = startAnnouncer(client);
    setMutedHere(true);
    const done = announcer.speakText("Test.", { force: true });
    await vi.advanceTimersByTimeAsync(0);
    renders[0]?.resolve(AUDIO);
    await done;
    expect(web.playAudio).toHaveBeenCalledTimes(1);
  });

  it("stops what is being said the moment it is muted, and not when it is unmuted", () => {
    setMutedHere(true);
    expect(web.stopSpeaking).toHaveBeenCalledTimes(1);
    expect(web.stopAudio).toHaveBeenCalledTimes(1);
    setMutedHere(false);
    expect(web.stopSpeaking).toHaveBeenCalledTimes(1);
  });
});

describe("the announcer and a daemon speech engine that is not installed (#144)", () => {
  interface Options {
    available: boolean | (() => boolean);
    probeFails?: boolean;
    renderFails?: boolean;
  }

  function speechClient(options: Options) {
    const calls = { probes: 0, renders: 0 };
    let settings: Record<string, unknown> = { ...DEFAULT_SPEECH, engine: "kokoro" };
    const client = {
      rpc(definition: unknown, input: unknown) {
        const name = (definition as { name?: string }).name;
        if (name === "settings.speech.read") {
          return Promise.resolve({ status: "ready", revision: "1", values: settings });
        }
        if (definition === listSpeechVoices) {
          calls.probes += 1;
          if (options.probeFails) return Promise.reject(new Error("unknown RPC"));
          const available = typeof options.available === "function" ? options.available() : options.available;
          return Promise.resolve({ available, voices: [] });
        }
        if (definition === renderSpeech) {
          calls.renders += 1;
          if (options.renderFails) return Promise.reject(new Error("render failed"));
          return Promise.resolve(AUDIO);
        }
        return Promise.reject(new Error("not in this test: " + String(name) + " " + JSON.stringify(input)));
      },
      paseo: { agents: { list: () => new Promise(() => undefined), subscribe: () => () => undefined } },
    } as unknown as PluginClientContext;
    return {
      client,
      calls,
      setSettings(next: Record<string, unknown>) {
        settings = { ...settings, ...next };
      },
    };
  }

  async function say(text: string): Promise<void> {
    const done = announcer!.speakEntry({ summary: { status: "ready", text, model: "m" } } as never);
    await vi.advanceTimersByTimeAsync(0);
    await done;
  }

  it("asks the daemon once whether the engine is installed, then never calls the failing render again", async function () {
    const { client, calls } = speechClient({ available: false });
    announcer = startAnnouncer(client);
    await say("One.");
    await say("Two.");
    await say("Three.");
    expect(calls.probes).toBe(1);
    expect(calls.renders).toBe(0);
    expect(web.speak).toHaveBeenCalledTimes(3);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("renders on the daemon as before when the engine is installed", async function () {
    const { client, calls } = speechClient({ available: true });
    announcer = startAnnouncer(client);
    await say("One.");
    await say("Two.");
    expect(calls.renders).toBe(2);
    expect(web.playAudio).toHaveBeenCalledTimes(2);
    expect(web.speak).not.toHaveBeenCalled();
  });

  it("still tries the render when the availability check itself fails", async function () {
    const { client, calls } = speechClient({ available: false, probeFails: true });
    announcer = startAnnouncer(client);
    await say("One.");
    expect(calls.renders).toBe(1);
    expect(web.playAudio).toHaveBeenCalledTimes(1);
  });

  it("keeps retrying the daemon after a one-off render failure while the engine is installed", async function () {
    const { client, calls } = speechClient({ available: true, renderFails: true });
    announcer = startAnnouncer(client);
    await say("One.");
    await say("Two.");
    expect(calls.renders).toBe(2);
    expect(web.speak).toHaveBeenCalledTimes(2);
  });

  it("checks again after the speech settings change", async function () {
    let installed = false;
    const { client, calls, setSettings } = speechClient({ available: () => installed });
    announcer = startAnnouncer(client);
    await say("One.");
    expect(calls.renders).toBe(0);
    installed = true;
    setSettings({ kokoroVoice: "am_michael" });
    await say("Two.");
    expect(calls.renders).toBe(1);
    expect(web.playAudio).toHaveBeenCalledTimes(1);
  });

  it("checks again when Test voice is pressed", async function () {
    let installed = false;
    const { client, calls } = speechClient({ available: () => installed });
    announcer = startAnnouncer(client);
    await say("One.");
    expect(calls.renders).toBe(0);
    installed = true;
    const done = announcer.speakText("Test.", { force: true });
    await vi.advanceTimersByTimeAsync(0);
    await done;
    expect(calls.renders).toBe(1);
  });

  it("lets Test voice reach the daemon when an earlier availability check answers missing after the press (#144 review)", async function () {
    // The first availability check is held until the test says so; later ones say installed.
    const held: Array<(available: boolean) => void> = [];
    const calls = { probes: 0, renders: 0 };
    const settings = { ...DEFAULT_SPEECH, engine: "kokoro" };
    const client = {
      rpc(definition: unknown) {
        const name = (definition as { name?: string }).name;
        if (name === "settings.speech.read") {
          return Promise.resolve({ status: "ready", revision: "1", values: settings });
        }
        if (definition === listSpeechVoices) {
          calls.probes += 1;
          if (calls.probes === 1) {
            return new Promise(function hold(resolve) {
              held.push((available) => resolve({ available, voices: [] }));
            });
          }
          return Promise.resolve({ available: true, voices: [] });
        }
        if (definition === renderSpeech) {
          calls.renders += 1;
          return Promise.resolve(AUDIO);
        }
        return Promise.reject(new Error("not in this test: " + String(name)));
      },
      paseo: { agents: { list: () => new Promise(() => undefined), subscribe: () => () => undefined } },
    } as unknown as PluginClientContext;
    announcer = startAnnouncer(client);
    const first = announcer.speakEntry({ summary: { status: "ready", text: "One.", model: "m" } } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(held).toHaveLength(1);
    // Pressed while the first check is still waiting for its answer.
    const test = announcer.speakText("Test.", { force: true });
    await vi.advanceTimersByTimeAsync(0);
    held[0]?.(false);
    await vi.advanceTimersByTimeAsync(0);
    await first;
    await test;
    expect(calls.renders).toBe(1);
    expect(web.playAudio).toHaveBeenCalledTimes(1);
  });

  it("does not speak when the user mutes while the availability check is waiting", async function () {
    const held: Array<(available: boolean) => void> = [];
    const settings = { ...DEFAULT_SPEECH, engine: "kokoro" };
    const client = {
      rpc(definition: unknown) {
        const name = (definition as { name?: string }).name;
        if (name === "settings.speech.read") {
          return Promise.resolve({ status: "ready", revision: "1", values: settings });
        }
        if (definition === listSpeechVoices) {
          return new Promise(function hold(resolve) {
            held.push((available) => resolve({ available, voices: [] }));
          });
        }
        return Promise.reject(new Error("not in this test: " + String(name)));
      },
      paseo: { agents: { list: () => new Promise(() => undefined), subscribe: () => () => undefined } },
    } as unknown as PluginClientContext;
    announcer = startAnnouncer(client);
    const done = announcer.speakEntry({ summary: { status: "ready", text: "One.", model: "m" } } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(held).toHaveLength(1);
    setMutedHere(true);
    held[0]?.(false);
    await vi.advanceTimersByTimeAsync(0);
    await done;
    expect(web.speak).not.toHaveBeenCalled();
    expect(web.playAudio).not.toHaveBeenCalled();
  });

  it("does not speak when the client unloads while the availability check is waiting", async function () {
    const held: Array<(available: boolean) => void> = [];
    const settings = { ...DEFAULT_SPEECH, engine: "kokoro" };
    const client = {
      rpc(definition: unknown) {
        const name = (definition as { name?: string }).name;
        if (name === "settings.speech.read") {
          return Promise.resolve({ status: "ready", revision: "1", values: settings });
        }
        if (definition === listSpeechVoices) {
          return new Promise(function hold(resolve) {
            held.push((available) => resolve({ available, voices: [] }));
          });
        }
        return Promise.reject(new Error("not in this test: " + String(name)));
      },
      paseo: { agents: { list: () => new Promise(() => undefined), subscribe: () => () => undefined } },
    } as unknown as PluginClientContext;
    announcer = startAnnouncer(client);
    const done = announcer.speakEntry({ summary: { status: "ready", text: "One.", model: "m" } } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(held).toHaveLength(1);
    announcer.stop();
    held[0]?.(true);
    await vi.advanceTimersByTimeAsync(0);
    await done;
    expect(web.speak).not.toHaveBeenCalled();
    expect(web.playAudio).not.toHaveBeenCalled();
  });

  it("checks again after a reload, which starts a new announcer", async function () {
    const { client, calls } = speechClient({ available: false });
    announcer = startAnnouncer(client);
    await say("One.");
    announcer.stop();
    announcer = startAnnouncer(client);
    await say("Two.");
    expect(calls.probes).toBe(2);
    expect(calls.renders).toBe(0);
  });
});
