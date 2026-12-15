#!/usr/bin/env node
/**
 * Native module preparation for the packaged Electron app.
 *
 * There is no fake binary, no `Module._load` patch, and no drivelist shim. The
 * three source-only addons must be compiled for Electron 45.4.1 on Windows:
 *
 *   drivelist@12.0.2       N-API
 *   native-keymap@2.5.0    raw V8 addon (must match Electron's V8 ABI)
 *   @theia/ffmpeg@1.77.1   N-API
 *
 * Standard path: Visual Studio 2022 Build Tools (Desktop development with C++)
 * plus Windows SDK, found through vswhere. The rebuild is the standard
 * `node-gyp` path with Electron headers:
 *
 *   npm rebuild drivelist native-keymap @theia/ffmpeg
 *     --runtime=electron --target=45.4.1
 *     --dist-url=https://electronjs.org/headers
 *
 * A machine without that toolchain fails this script explicitly. It is not
 * allowed to substitute prebuilt binaries in the normal build path.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ELECTRON_VERSION = "45.4.1";
const vswhere = "C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe";
const addons = [
  ["drivelist", path.resolve("node_modules", "drivelist", "build", "Release", "drivelist.node")],
  ["native-keymap", path.resolve("node_modules", "native-keymap", "build", "Release", "keymapping.node")],
  ["@theia/ffmpeg", path.resolve("node_modules", "@theia", "ffmpeg", "build", "Release", "ffmpeg.node")],
  ["keytar", path.resolve("node_modules", "keytar", "build", "Release", "keytar.node")],
];

const vswhereExists = fs.existsSync(vswhere);
const visualStudio = vswhereExists
  ? spawnSync(vswhere, [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath",
    ], { encoding: "utf8" }).stdout?.trim()
  : "";

if (!visualStudio) {
  console.error(
    [
      "No Visual Studio C++ toolchain was found.",
      "Install Visual Studio 2022 Build Tools with 'Desktop development with C++'",
      "and the Windows SDK 10.0.26100.0, then run this script again.",
      "The normal build path does not accept prebuilt substitute binaries.",
    ].join("\n"),
  );
  process.exit(2);
}

const npmExec = process.env.npm_execpath;
if (!npmExec) {
  console.error("Run this script through npm (npm run prepare:native) so npm_execpath is available.");
  process.exit(2);
}

const result = spawnSync(
  process.execPath,
  [
    npmExec,
    "rebuild",
    "drivelist",
    "native-keymap",
    "@theia/ffmpeg",
    "--runtime=electron",
    `--target=${ELECTRON_VERSION}`,
    "--dist-url=https://electronjs.org/headers",
  ],
  { stdio: "inherit", shell: false },
);
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

const report = {
  preparedAt: new Date().toISOString(),
  electron: ELECTRON_VERSION,
  visualStudio,
  addons: addons.map(([name, file]) => ({ name, file, present: isPe(file) })),
};
console.log(JSON.stringify(report, undefined, 2));
if (!report.addons.every(addon => addon.present)) {
  console.error("One or more native addons are missing or are not PE binaries.");
  process.exit(1);
}

function isPe(file) {
  try {
    const fd = fs.openSync(file, "r");
    const header = Buffer.alloc(2);
    fs.readSync(fd, header, 0, 2, 0);
    fs.closeSync(fd);
    return header.toString("latin1") === "MZ";
  } catch {
    return false;
  }
}
