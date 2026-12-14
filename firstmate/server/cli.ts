/**
 * The `paseo` CLI, for what the plugin SDK does not offer.
 *
 * `PaseoAgentHandle` can send, archive and answer a permission, but it cannot
 * stop a turn — the handle has no cancel. The CLI can (`paseo stop <id>`, a
 * no-op for an idle agent), and plugin code runs unsandboxed next to the
 * daemon, so that is the way in. Likewise the SDK can title a workspace but
 * not rename a project, and nothing in the plugin API says where the plugin
 * is installed, which `paseo plugin ls` does.
 */
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { access, constants, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import { windowsPath } from "./windows-path";
import { paseoHome } from "./data-dir";

/** Where an install puts the binary, for a daemon started with a bare PATH. */
const EXTRA_CLI_DIRS = ["/usr/local/bin", "/opt/homebrew/bin"];

const CLI_TIMEOUT_MS = 30_000;

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

let cliLookup: Promise<string | null> | null = null;

/**
 * The daemon hands its plugins `PASEO_CLI`, the CLI it shipped with (seen on
 * 0.9.1), which is the one that surely speaks its protocol; `PATH` and the
 * usual install directories are the fallback for a daemon that does not.
 */
async function findCli(): Promise<string | null> {
  const shipped = process.env.PASEO_CLI?.trim();
  const windows = process.platform === "win32";
  const onPath = windows ? windowsPath(process.env) : (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const dirs = windows ? onPath : [...onPath, join(homedir(), ".local", "bin"), ...EXTRA_CLI_DIRS];
  const names = windows ? ["paseo.exe", "paseo.cmd", "paseo.bat"] : ["paseo"];
  const candidates = [
    ...(shipped === undefined || shipped === "" ? [] : [shipped]),
    ...dirs.flatMap((dir) => names.map((name) => join(dir, name))),
  ];
  for (const candidate of candidates) {
    try {
      if (windows) {
        if (!/\.(exe|cmd|bat)$/i.test(candidate) || !(await stat(candidate)).isFile()) continue;
      } else {
        await access(candidate, constants.X_OK);
      }
      return candidate;
    } catch {
      // Not in this directory; try the next one.
    }
  }
  return null;
}

/** The CLI's absolute path, looked up once per plugin process. */
function paseoCli(): Promise<string | null> {
  cliLookup ??= findCli();
  return cliLookup;
}

// Paseo 0.16 caret-escapes even inside quoted paths, where cmd treats the carets
// literally. Expand the whole line once so %NAME% in a path or argument stays
// literal too. Keep quotes paired through both cmd and the launcher's %*.
function launch(cli: string, args: string[]) {
  const stdio: ["ignore", "pipe", "pipe"] = ["ignore", "pipe", "pipe"];
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(cli)) {
    return spawnProcess(cli, args, { stdio, shell: false });
  }
  const line = [cli, ...args].map((word) => {
    if (/[\r\n]/.test(word)) throw new Error("A Windows batch argument cannot contain a newline.");
    const escaped = word.replace(/(\\*)"/g, '$1$1""').replace(/\\+$/, "$&$&");
    return '"' + escaped + '"';
  }).join(" ");
  return spawnProcess(process.env.ComSpec || "cmd.exe", ["/d", "/v:off", "/s", "/c", '"%FIRSTMATE_CLI_LINE%"'], {
    stdio,
    shell: false,
    windowsVerbatimArguments: true,
    env: { ...process.env, FIRSTMATE_CLI_LINE: line },
  });
}

export function spawnCli(cli: string, args: string[], timeoutMs: number): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = launch(cli, args);
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      void terminateProcess(child).catch((error) => {
        console.error("[firstmate] could not stop the CLI process tree:", error);
        child.kill("SIGKILL");
      });
      reject(new Error(`paseo ${args[0] ?? ""} did not finish within ${timeoutMs / 1000} seconds`));
    }, timeoutMs);
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** The CLI's complaint: the message out of its JSON error, or its first line. */
export function cliError(result: CliResult): string {
  for (const stream of [result.stderr, result.stdout]) {
    const text = stream.trim();
    if (text === "") continue;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not JSON; the text itself is the complaint.
    }
    if (typeof parsed === "object" && parsed !== null) {
      const error = (parsed as { error?: { message?: unknown } }).error;
      if (typeof error?.message === "string" && error.message.trim() !== "") return error.message.trim();
    }
    return text.split("\n")[0] ?? text;
  }
  return `exit ${result.code}`;
}

/**
 * Interrupts the agent's current turn; the agent and its worktree stay.
 * `--home` rather than the inherited `PASEO_HOME`, so the CLI always reaches
 * the daemon this plugin runs inside.
 */
export async function stopAgent(agentId: string): Promise<void> {
  const cli = await paseoCli();
  if (cli === null) {
    throw new Error("The `paseo` command is not on the daemon's PATH, so a turn cannot be interrupted from here.");
  }
  const result = await spawnCli(cli, ["stop", agentId, "--home", paseoHome(), "--json"], CLI_TIMEOUT_MS);
  if (result.code !== 0) throw new Error(`paseo stop failed: ${cliError(result)}`);
}

/** The directory `paseo plugin ls --json` lists for a plugin: where the daemon loads it from, however installed. */
export function pluginPathIn(listing: string, pluginId: string): string | null {
  let plugins: unknown;
  try {
    plugins = JSON.parse(listing);
  } catch {
    return null;
  }
  if (!Array.isArray(plugins)) return null;
  const entry: unknown = plugins.find(
    (plugin: unknown) => typeof plugin === "object" && plugin !== null && Reflect.get(plugin, "id") === pluginId,
  );
  const path: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, "path") : null;
  return typeof path === "string" && path !== "" ? path : null;
}

/** Where the daemon loads a plugin from — a directory install's folder, or an npm install's package. */
export async function pluginDirectory(pluginId: string): Promise<string> {
  const cli = await paseoCli();
  if (cli === null) throw new Error("The `paseo` command is not on the daemon's PATH, so the plugin cannot find its own files.");
  const result = await spawnCli(cli, ["plugin", "ls", "--home", paseoHome(), "--json"], CLI_TIMEOUT_MS);
  if (result.code !== 0) throw new Error(`paseo plugin ls failed: ${cliError(result)}`);
  const path = pluginPathIn(result.stdout, pluginId);
  if (path === null) throw new Error(`paseo plugin ls does not list a directory for ${pluginId}.`);
  return path;
}

/** Sets the name Paseo shows for a project, as `paseo project rename` does. */
export async function renameProject(projectId: string, name: string): Promise<void> {
  const cli = await paseoCli();
  if (cli === null) throw new Error("The `paseo` command is not on the daemon's PATH, so a project cannot be renamed.");
  const result = await spawnCli(
    cli,
    ["project", "rename", projectId, name, "--home", paseoHome(), "--json"],
    CLI_TIMEOUT_MS,
  );
  if (result.code !== 0) throw new Error(`paseo project rename failed: ${cliError(result)}`);
}
