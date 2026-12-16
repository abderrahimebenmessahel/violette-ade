import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import path from "node:path";

/**
 * Run a PowerShell command on Windows CI and local hosts. PowerShell 7 is
 * preferred; the Windows PowerShell 5.1 fallback resets PSModulePath so a
 * child launched from a `pwsh` step can still autoload Security/CimCmdlets.
 */
export function runPowerShell(
  command: string,
  timeoutMs = 30_000,
): SpawnSyncReturns<string> | null {
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command];
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  const env = { ...process.env };
  env.PSModulePath = [
    path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules"),
    process.env.ProgramFiles
      ? path.join(process.env.ProgramFiles, "WindowsPowerShell", "Modules")
      : null,
    process.env.USERPROFILE
      ? path.join(process.env.USERPROFILE, "Documents", "WindowsPowerShell", "Modules")
      : null,
  ]
    .filter((entry): entry is string => entry !== null)
    .join(path.delimiter);
  let last: SpawnSyncReturns<string> | null = null;
  for (const attempt of [
    { executable: "pwsh", env: process.env },
    { executable: "powershell.exe", env },
  ]) {
    const result = spawnSync(attempt.executable, args, {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
      env: attempt.env,
    });
    last = result;
    if (result.error === undefined && result.status === 0) return result;
  }
  return last;
}
