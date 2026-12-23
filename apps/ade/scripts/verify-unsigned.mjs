#!/usr/bin/env node
/**
 * Verify the packaged Windows executable is unsigned and that signing was not
 * silently enabled. Uses Windows' Authenticode status, not a filename check.
 *
 * Prefer PowerShell 7 (`pwsh`) and reset `PSModulePath` for the Windows
 * PowerShell 5.1 fallback: a 5.1 child launched from a `pwsh` CI step inherits
 * PowerShell 7 module paths and otherwise fails to autoload
 * Microsoft.PowerShell.Security.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const productName = "Violette ADE";
const exe = path.resolve("dist-release2", "win-unpacked", `${productName}.exe`);
if (!fs.existsSync(exe)) {
  console.error(`Packaged executable not found: ${exe}`);
  process.exit(2);
}

const script = [
  "$ErrorActionPreference='Stop'",
  `$sig = Get-AuthenticodeSignature -LiteralPath '${exe.replace(/'/g, "''")}'`,
  "$sig | Select-Object @{Name='Status';Expression={$_.Status.ToString()}},StatusMessage,SignerCertificate | ConvertTo-Json -Compress",
].join("; ");
const result = runAuthenticode(script);
if (result === null || result.status !== 0) {
  console.error(
    result?.stderr ||
      result?.stdout ||
      result?.error?.message ||
      "Get-AuthenticodeSignature failed",
  );
  process.exit(2);
}
let signature;
try {
  signature = JSON.parse(result.stdout.trim());
} catch {
  console.error(`Could not parse Authenticode result: ${result.stdout}`);
  process.exit(2);
}
const status = String(signature.Status ?? "");
const report = {
  exe,
  bytes: fs.statSync(exe).size,
  sha256: sha256(exe),
  authenticodeStatus: status,
  signed: status !== "NotSigned" && status !== "0",
  signer: signature.SignerCertificate ?? null,
};
console.log(JSON.stringify(report, undefined, 2));
if (status !== "NotSigned" && status !== "0") {
  console.error(`Expected an unsigned executable, got Authenticode status '${status}'.`);
  process.exit(1);
}

function runAuthenticode(command) {
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command];
  const attempts = [
    { executable: "pwsh", env: process.env },
    { executable: "powershell.exe", env: windowsPowerShellEnv() },
  ];
  let last = null;
  for (const attempt of attempts) {
    const result = spawnSync(attempt.executable, args, {
      encoding: "utf8",
      windowsHide: true,
      env: attempt.env,
    });
    last = result;
    if (result.error === undefined && result.status === 0) return result;
  }
  return last;
}

function windowsPowerShellEnv() {
  const env = { ...process.env };
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  const systemModules = path.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "Modules",
  );
  const programModules = process.env.ProgramFiles
    ? path.join(process.env.ProgramFiles, "WindowsPowerShell", "Modules")
    : null;
  const userModules = process.env.USERPROFILE
    ? path.join(process.env.USERPROFILE, "Documents", "WindowsPowerShell", "Modules")
    : null;
  env.PSModulePath = [systemModules, programModules, userModules]
    .filter((entry) => entry !== null)
    .join(path.delimiter);
  return env;
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
