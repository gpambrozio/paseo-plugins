import { spawnProcess } from "@getpaseo/plugin/server";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { windowsPath } from "./windows-path";
import type { RunOptions } from "./watch-run";

// The SDK's taskkill /T needs a live parent. Instead the only job handle belongs
// to this supervisor. Assign it before starting the interpreter so even a detached
// grandchild inherits membership. Killing the supervisor closes the job handle.
// The fixed program receives paths and flags as data, never PowerShell source.
const supervisor = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.ComponentModel;

public static class WatchJob {
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int size);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool QueryInformationJobObject(IntPtr job, int kind, [Out] byte[] info, int size, IntPtr length);

  public static int Run(string exe, string args, string cwd) {
    var job = CreateJobObject(IntPtr.Zero, null);
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.LimitFlags follows two LARGE_INTEGERs.
    var limits = new byte[IntPtr.Size == 8 ? 144 : 112];
    BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length)
        || !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle))
      throw new Win32Exception();

    var start = new ProcessStartInfo(exe, args) {
      UseShellExecute = false, WorkingDirectory = cwd, RedirectStandardInput = true
    };
    using (var child = Process.Start(start)) {
      child.StandardInput.Close();
      child.WaitForExit();
      // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses includes us.
      var accounting = new byte[48];
      while (true) {
        if (!QueryInformationJobObject(job, 1, accounting, accounting.Length, IntPtr.Zero))
          throw new Win32Exception();
        if (BitConverter.ToUInt32(accounting, 40) == 1) return child.ExitCode;
        System.Threading.Thread.Sleep(50);
      }
    }
  }
}
'@
$exe = $env:FM_EXE
$arguments = $env:FM_ARGS
$cwd = $env:FM_CWD
$env:FM_EXE = $env:FM_ARGS = $env:FM_CWD = $null
exit [WatchJob]::Run($exe, $arguments, $cwd)
`;

export async function resolveInterpreter(name: string, { cwd, env }: RunOptions): Promise<string> {
  const dirs = /[\\/:]/.test(name) ? [cwd] : windowsPath(env);
  for (const dir of dirs) {
    const file = resolve(cwd, dir, name);
    try {
      if ((await stat(file)).isFile()) return file;
    } catch {
      // Missing or inaccessible PATH entry.
    }
  }
  throw new Error("ENOENT: cannot find " + name);
}

export function windowsWatch(exe: string, flags: string[], script: string, { cwd, env }: RunOptions) {
  const system = join(process.env.SystemRoot!, "System32");
  // Neither a Windows filename nor a parsed flag can contain a double quote.
  const args = [...flags, script].map((arg) => '"' + arg.replace(/\\+$/, "$&$&") + '"').join(" ");
  return spawnProcess(join(system, "WindowsPowerShell/v1.0/powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(supervisor, "utf16le").toString("base64"),
  ], {
    cwd: system,
    env: { TEMP: process.env.TEMP, TMP: process.env.TMP, ...env, FM_EXE: exe, FM_ARGS: args, FM_CWD: cwd },
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });
}
