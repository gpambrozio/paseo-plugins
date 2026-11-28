import { describe, expect, it } from "vitest";

import {
  kokoroArguments,
  kokoroLangForVoice,
  kokoroVoiceDetail,
  parseKokoroVoices,
} from "./kokoro";

describe("kokoroLangForVoice", () => {
  it("maps standard Kokoro voice prefixes to CLI language codes", () => {
    expect(kokoroLangForVoice("am_michael")).toBe("en-us");
    expect(kokoroLangForVoice("af_heart")).toBe("en-us");
    expect(kokoroLangForVoice("bm_george")).toBe("en-gb");
    expect(kokoroLangForVoice("ff_siwis")).toBe("fr-fr");
    expect(kokoroLangForVoice("custom_voice")).toBeNull();
    expect(kokoroLangForVoice("")).toBeNull();
  });
});

describe("kokoroVoiceDetail", () => {
  it("formats locale and gender for standard Kokoro voices", () => {
    expect(kokoroVoiceDetail("am_michael")).toBe("en_US · male");
    expect(kokoroVoiceDetail("bf_emma")).toBe("en_GB · female");
    expect(kokoroVoiceDetail("custom")).toBe("");
  });
});

describe("parseKokoroVoices", () => {
  it("parses JSON output from `kokoro voices --json`", () => {
    const json = JSON.stringify({ voices: ["am_michael", "bm_george", "af_heart"] });
    expect(parseKokoroVoices(json)).toEqual([
      { name: "am_michael", lang: "en_US · male" },
      { name: "bm_george", lang: "en_GB · male" },
      { name: "af_heart", lang: "en_US · female" },
    ]);
  });

  it("falls back to line-separated output", () => {
    expect(parseKokoroVoices("am_fenrir\nbm_daniel\n")).toEqual([
      { name: "am_fenrir", lang: "en_US · male" },
      { name: "bm_daniel", lang: "en_GB · male" },
    ]);
  });
});

describe("kokoroArguments", () => {
  it("writes a WAV from stdin and passes voice, lang, and speed when requested", () => {
    expect(kokoroArguments({ voice: "", rate: 1 }, "/tmp/x.wav")).toEqual([
      "speak",
      "-o",
      "/tmp/x.wav",
      "-f",
      "wav",
    ]);
    expect(kokoroArguments({ voice: " am_michael ", rate: 1.2 }, "/tmp/x.wav")).toEqual([
      "speak",
      "-o",
      "/tmp/x.wav",
      "-f",
      "wav",
      "-v",
      "am_michael",
      "--lang",
      "en-us",
      "--speed",
      "1.2",
    ]);
    expect(kokoroArguments({ voice: "bm_george", rate: 1 }, "/tmp/x.wav")).toEqual([
      "speak",
      "-o",
      "/tmp/x.wav",
      "-f",
      "wav",
      "-v",
      "bm_george",
      "--lang",
      "en-gb",
    ]);
  });
});
