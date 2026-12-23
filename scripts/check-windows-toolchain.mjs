#!/usr/bin/env node
/**
 * Standard Windows toolchain assertion for the production workspace.
 *
 * The A6 CI gate may not fall back to prebuilt binaries or fake native modules.
 * When VIOLETTE_ENFORCE_NATIVE_TOOLCHAIN=1 (CI), this asserts the pinned MSVC and
 * Windows SDK are actually installed by the image. Locally the check reports
 * NOT_APPLICABLE instead of failing a developer without Visual Studio.
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const FAIL = 1;

if (process.platform !== "win32") {
  console.log("[native-toolchain] NOT_APPLICABLE: not Windows");
  process.exit(0);
}

for (const [name, expected] of Object.entries({
  VIOLETTE_GATE_ALLOW_PREBUILT: "1",
  VIOLETTE_GATE_NATIVE_PREBUILT: "1",
  VIOLETTE_ALLOW_PREBUILT: "1",
})) {
  if (process.env[name] === expected) {
    console.error(`[native-toolchain] FAIL: ${name}=1 is a prebuilt fallback and is prohibited`);
    process.exit(FAIL);
  }
}

if (process.env["VIOLETTE_ENFORCE_NATIVE_TOOLCHAIN"] !== "1") {
  console.log(
    "[native-toolchain] NOT_APPLICABLE: VIOLETTE_ENFORCE_NATIVE_TOOLCHAIN is not 1 (local run)",
  );
  process.exit(0);
}

const msvcExpected = process.env["VIOLETTE_MSVC_VERSION"] ?? "14.44.35207";
const sdkExpected = process.env["VIOLETTE_WINDOWS_SDK_VERSION"] ?? "10.0.26100.0";

const vswhere = [
  "C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe",
  "C:\\Program Files\\Microsoft Visual Studio\\Installer\\vswhere.exe",
].find((candidate) => existsSync(candidate));
if (vswhere === undefined) {
  console.error("[native-toolchain] FAIL: vswhere.exe not found; no Visual Studio Build Tools");
  process.exit(FAIL);
}

const result = spawnSync(
  vswhere,
  [
    "-latest",
    "-products",
    "*",
    "-requires",
    "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
    "-property",
    "installationPath",
  ],
  { encoding: "utf8", shell: false, windowsHide: true, timeout: 60_000 },
);
const installationPath = String(result.stdout).trim();
if (result.status !== 0 || installationPath.length === 0) {
  console.error("[native-toolchain] FAIL: no Visual Studio installation with the C++ toolchain");
  process.exit(FAIL);
}

// The pinned value is the VC Tools version, not the VS installation version.
const pinnedCl = path.join(
  installationPath,
  "VC",
  "Tools",
  "MSVC",
  msvcExpected,
  "bin",
  "Hostx64",
  "x64",
  "cl.exe",
);
if (!existsSync(pinnedCl)) {
  console.error(
    `[native-toolchain] FAIL: pinned MSVC ${msvcExpected} cl.exe is not installed (${pinnedCl})`,
  );
  process.exit(FAIL);
}

const sdkRoot = process.env["VIOLETTE_WINDOWS_SDK_ROOT"] ?? "C:\\Program Files (x86)\\Windows Kits\\10";
const pinnedSdkHeader = path.join(sdkRoot, "Include", sdkExpected, "um", "windows.h");
if (!existsSync(pinnedSdkHeader)) {
  console.error(
    `[native-toolchain] FAIL: pinned Windows SDK ${sdkExpected} windows.h is not installed (${pinnedSdkHeader})`,
  );
  process.exit(FAIL);
}

console.log(
  `[native-toolchain] PASS: MSVC ${msvcExpected} (${pinnedCl}), Windows SDK ${sdkExpected}, no prebuilt fallback`,
);
