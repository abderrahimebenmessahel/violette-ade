#!/usr/bin/env node
/**
 * Verify the packaged Windows executable is unsigned and that signing was not
 * silently enabled. Uses Windows' Authenticode status, not a filename check.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const productName = "Nova ADE";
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
const result = spawnSync(
  "powershell.exe",
  ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
  { encoding: "utf8", windowsHide: true },
);
if (result.status !== 0) {
  console.error(result.stderr || result.stdout || "Get-AuthenticodeSignature failed");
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

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
