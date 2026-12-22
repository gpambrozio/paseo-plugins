import type { PluginClientContext } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderSpeech } from "../shared/herald";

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
