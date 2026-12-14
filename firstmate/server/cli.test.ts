import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", { spy: true });

describe.runIf(process.platform === "win32")("Windows Paseo launcher", () => {
  let dir: string;
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  async function fixture() {
    dir = await mkdtemp(join(tmpdir(), "Paseo; & (tools) %TEMP% "));
    const cli = join(dir, "paseo.cmd");
    vi.stubEnv("PASEO_HOME", dir);
    vi.stubEnv("PASEO_CLI", cli);
    await writeFile(cli, '@echo off\r\n"' + process.execPath + '" "%~dp0fixture.cjs" %*\r\n');
    await writeFile(join(dir, "fixture.cjs"), [
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'fs.writeFileSync(__dirname + "/args", JSON.stringify(args));',
      'if (args[0] === "plugin") console.log(JSON.stringify([{ id: "firstmate", path: process.cwd() }]));',
      'if (args[0] === "stop") { console.error(JSON.stringify({ error: { message: "no agent" } })); process.exitCode = 3; }',
      'if (args[0] === "wait") { fs.writeFileSync(__dirname + "/pid", String(process.pid)); setTimeout(() => {}, 30000); }',
    ].join("\n"));
    return cli;
  }

  it("finds the bundled templates, renders the charter and preserves CLI argv and errors", async () => {
    await fixture();
    const { renderCharter } = await import("./charter");
    const { renameProject, stopAgent } = await import("./cli");
    // Simulate the in-memory bundle with no templates beside the module.
    vi.mocked(stat).mockRejectedValueOnce(new Error("no adjacent directory"));
    const charter = await renderCharter({ home: dir, crewProvider: "", crewModeId: "" });
    expect(charter).toContain(dir);
    const args = async () => JSON.parse(await readFile(join(dir, "args"), "utf8"));
    expect(await args()).toEqual(["plugin", "ls", "--home", dir, "--json"]);
    const name = 'A & B "test" | (x) ^! %TEMP% <file>\\';
    await renameProject("project", name);
    expect(await args()).toEqual(["project", "rename", "project", name, "--home", dir, "--json"]);
    await expect(stopAgent("missing")).rejects.toThrow("paseo stop failed: no agent");
  });

  it("finds paseo.cmd before a Unix shim on PATH", async () => {
    await fixture();
    vi.stubEnv("PASEO_CLI", undefined);
    vi.stubEnv("PATH", `"${dir}"`);
    await writeFile(join(dir, "paseo"), "#!/bin/sh\n");
    const { pluginDirectory } = await import("./cli");
    expect(await pluginDirectory("firstmate")).toBe(process.cwd());
  });

  it.each(["\r", "\n"])("rejects batch arguments containing %j", async (newline) => {
    const cli = await fixture();
    const { spawnCli } = await import("./cli");
    await expect(spawnCli(cli, ["stop", "a" + newline + "b"], 2000)).rejects.toThrow(/newline/);
    await expect(stat(join(dir, "args"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("terminates the process behind a timed-out launcher", async () => {
    const cli = await fixture();
    const { spawnCli } = await import("./cli");
    await expect(spawnCli(cli, ["wait"], 1500)).rejects.toThrow("did not finish within 1.5 seconds");
    const pid = Number(await readFile(join(dir, "pid"), "utf8"));
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 });
    await expect(spawnCli(join(dir, "missing.exe"), [], 1500)).rejects.toThrow(/ENOENT/);
  });
});
