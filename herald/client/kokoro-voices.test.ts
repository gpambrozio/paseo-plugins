import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readKokoroVoices } from "../server/kokoro";
import type { SpeechVoicesResult } from "../shared/herald";
import {
  createKokoroVoiceController,
  kokoroSourceLabel,
  kokoroVoiceHint,
  kokoroVoicePickerDisabled,
  visitSettingsDaemonVoices,
  type DaemonVoicesFetcher,
} from "./kokoro-voices";

describe("Kokoro voice loading in Settings", () => {
  const dirs: string[] = [];

  afterEach(async function () {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function writeKokoroStub(script: string): Promise<{ dir: string; bin: string; log: string }> {
    const dir = await mkdtemp(join(tmpdir(), "herald-settings-kokoro-"));
    dirs.push(dir);
    const bin = join(dir, "kokoro");
    const log = join(dir, "invocations.log");
    await writeFile(bin, `#!/bin/sh\necho "$*" >> "${log}"\n${script}\n`, "utf8");
    await chmod(bin, 0o755);
    return { dir, bin, log };
  }

  function makeFetcher(env: NodeJS.ProcessEnv): {
    calls: Array<{ engine: "say" | "kokoro"; includeVoices: boolean }>;
    fetchVoices: DaemonVoicesFetcher;
  } {
    const calls: Array<{ engine: "say" | "kokoro"; includeVoices: boolean }> = [];
    const fetchVoices: DaemonVoicesFetcher = async function fetchVoices(input): Promise<SpeechVoicesResult> {
      calls.push(input);
      if (input.engine === "say") {
        return { available: true, voices: [{ name: "Samantha", lang: "en_US" }] };
      }
      return readKokoroVoices({ includeVoices: input.includeVoices, env });
    };
    return { calls, fetchVoices };
  }

  it("does not invoke kokoro when visiting Settings with say or web selected", async function () {
    const stub = await writeKokoroStub('echo \'{"voices":["am_michael","af_heart"]}\'');
    const { calls, fetchVoices } = makeFetcher({ KOKORO_BIN: stub.bin });
    const controller = createKokoroVoiceController();

    // Simulate initial mount while settings are still loading (`null`), then resolving to `say`.
    const first = await visitSettingsDaemonVoices(controller, null, fetchVoices);
    expect(first.say.available).toBe(true);
    await controller.syncEngine("say", fetchVoices);

    // Revisit Settings with `web` selected.
    const second = await visitSettingsDaemonVoices(controller, "web", fetchVoices);

    expect(existsSync(stub.log)).toBe(false);
    expect(calls.filter((call) => call.engine === "kokoro")).toEqual([
      { engine: "kokoro", includeVoices: false },
      { engine: "kokoro", includeVoices: false },
    ]);
    expect(second.kokoro).toEqual({
      available: true,
      phase: "idle",
      voices: [],
      error: null,
    });
    expect(kokoroSourceLabel(second.kokoro)).toBe("Local Kokoro (kokoro)");
  });

  it("reports missing executable separately and skips voice enumeration", async function () {
    const dir = await mkdtemp(join(tmpdir(), "herald-settings-missing-"));
    dirs.push(dir);
    const { calls, fetchVoices } = makeFetcher({ KOKORO_BIN: join(dir, "missing-kokoro") });
    const controller = createKokoroVoiceController();

    const visit = await visitSettingsDaemonVoices(controller, "kokoro", fetchVoices);
    expect(visit.kokoro).toEqual({
      available: false,
      phase: "idle",
      voices: [],
      error: null,
    });
    expect(kokoroSourceLabel(visit.kokoro)).toBe("Local Kokoro (kokoro) — not installed");
    expect(kokoroVoicePickerDisabled(visit.kokoro)).toBe(true);
    expect(kokoroVoiceHint(visit.kokoro)).toContain("kokoro-cli");
    expect(calls.filter((call) => call.engine === "kokoro")).toEqual([
      { engine: "kokoro", includeVoices: false },
    ]);
  });

  it("loads voices once kokoro is selected and caches them across Settings visits", async function () {
    const stub = await writeKokoroStub('echo \'{"voices":["am_michael","bf_emma"]}\'');
    const { fetchVoices } = makeFetcher({ KOKORO_BIN: stub.bin });
    const controller = createKokoroVoiceController();

    await visitSettingsDaemonVoices(controller, "say", fetchVoices);
    expect(existsSync(stub.log)).toBe(false);

    const selected = await controller.syncEngine("kokoro", fetchVoices);
    expect(selected).toEqual({
      available: true,
      phase: "ready",
      voices: [
        { name: "am_michael", lang: "en_US · male" },
        { name: "bf_emma", lang: "en_GB · female" },
      ],
      error: null,
    });
    expect(kokoroVoicePickerDisabled(selected)).toBe(false);
    expect(await readFile(stub.log, "utf8")).toBe("voices --json\n");

    // Reopening Settings while cached probes availability without re-running `kokoro voices`.
    await visitSettingsDaemonVoices(controller, "kokoro", fetchVoices);
    expect(await readFile(stub.log, "utf8")).toBe("voices --json\n");
  });

  it("keeps kokoro marked installed on setup errors, avoids retry on reopen, and allows explicit reload", async function () {
    let setupDone = false;
    const controller = createKokoroVoiceController();
    let invocations = 0;

    const fetchVoices: DaemonVoicesFetcher = async function fetchVoices(input): Promise<SpeechVoicesResult> {
      if (input.engine === "say") {
        return { available: true, voices: [] };
      }
      if (!input.includeVoices) {
        return { available: true, voices: [] };
      }
      invocations += 1;
      if (!setupDone) {
        return {
          available: true,
          voices: [],
          error: "kokoro voices failed (Error: model not found). Run `kokoro setup` on the daemon to download and verify the voice models.",
        };
      }
      return {
        available: true,
        voices: [{ name: "af_heart", lang: "en_US · female" }],
      };
    };

    const failed = await visitSettingsDaemonVoices(controller, "kokoro", fetchVoices);
    expect(invocations).toBe(1);
    expect(failed.kokoro.available).toBe(true);
    expect(failed.kokoro.phase).toBe("error");
    expect(failed.kokoro.error).toContain("kokoro setup");
    expect(kokoroSourceLabel(failed.kokoro)).toBe("Local Kokoro (kokoro)");
    expect(kokoroVoicePickerDisabled(failed.kokoro)).toBe(true);
    expect(kokoroVoiceHint(failed.kokoro)).toContain("kokoro setup");

    // Reopening Settings does not repeat the failing download/setup attempt automatically.
    await visitSettingsDaemonVoices(controller, "kokoro", fetchVoices);
    expect(invocations).toBe(1);

    // After user runs `kokoro setup`, clicking Reload fetches the voices.
    setupDone = true;
    const reloaded = await controller.requestVoices(fetchVoices);
    expect(invocations).toBe(2);
    expect(reloaded).toEqual({
      available: true,
      phase: "ready",
      voices: [{ name: "af_heart", lang: "en_US · female" }],
      error: null,
    });
    expect(kokoroVoicePickerDisabled(reloaded)).toBe(false);
  });
});
