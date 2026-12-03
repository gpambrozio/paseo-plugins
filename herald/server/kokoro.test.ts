import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  kokoroArguments,
  kokoroLangForVoice,
  kokoroVoiceDetail,
  parseKokoroVoices,
  readKokoroVoices,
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
  it("writes a WAV from stdin and always passes speed alongside optional voice and lang", () => {
    expect(kokoroArguments({ voice: "", rate: 1 }, "/tmp/x.wav")).toEqual([
      "speak",
      "-o",
      "/tmp/x.wav",
      "-f",
      "wav",
      "--speed",
      "1",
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
      "--speed",
      "1",
    ]);
    expect(kokoroArguments({ voice: "af_heart", rate: 0.8 }, "/tmp/x.wav")).toEqual([
      "speak",
      "-o",
      "/tmp/x.wav",
      "-f",
      "wav",
      "-v",
      "af_heart",
      "--lang",
      "en-us",
      "--speed",
      "0.8",
    ]);
  });
});

describe("readKokoroVoices", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function writeStub(script: string): Promise<{ dir: string; bin: string; log: string }> {
    const dir = await mkdtemp(join(tmpdir(), "herald-kokoro-test-"));
    dirs.push(dir);
    const bin = join(dir, "kokoro");
    const log = join(dir, "invocations.log");
    await writeFile(bin, `#!/bin/sh\necho "$*" >> "${log}"\n${script}\n`, "utf8");
    await chmod(bin, 0o755);
    return { dir, bin, log };
  }

  it("checks executable presence without invoking kokoro when includeVoices is false", async () => {
    const stub = await writeStub('echo \'{"voices":["am_michael"]}\'');
    const result = await readKokoroVoices({ includeVoices: false, env: { KOKORO_BIN: stub.bin } });
    expect(result).toEqual({ available: true, voices: [] });
    expect(existsSync(stub.log)).toBe(false);
  });

  it("reports available: false without an error when the executable is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "herald-kokoro-missing-"));
    dirs.push(dir);
    const result = await readKokoroVoices({
      includeVoices: true,
      env: { KOKORO_BIN: join(dir, "missing-kokoro") },
    });
    expect(result).toEqual({ available: false, voices: [] });
  });

  it("keeps available: true and returns an error when listing voices fails", async () => {
    const stub = await writeStub('echo "Error: model not ready" >&2\nexit 2');
    const result = await readKokoroVoices({ includeVoices: true, env: { KOKORO_BIN: stub.bin } });
    expect(result.available).toBe(true);
    expect(result.voices).toEqual([]);
    expect(result.error).toContain("kokoro setup");
    expect(await readFile(stub.log, "utf8")).toContain("voices --json");
  });

  it("lists parsed voices when includeVoices is true", async () => {
    const stub = await writeStub('echo \'{"voices":["am_michael","bf_emma"]}\'');
    const result = await readKokoroVoices({ includeVoices: true, env: { KOKORO_BIN: stub.bin } });
    expect(result).toEqual({
      available: true,
      voices: [
        { name: "am_michael", lang: "en_US · male" },
        { name: "bf_emma", lang: "en_GB · female" },
      ],
    });
    expect(await readFile(stub.log, "utf8")).toContain("voices --json");
  });
});
