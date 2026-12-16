#!/usr/bin/env node
/**
 * Production toolchain preflight.
 *
 * Development/CI pins Node 22.24.0 and npm 10.9.9, compiles TypeScript to
 * JavaScript, and does not rely on Node type stripping. The packaged runtime
 * sidecar is separately testable with Electron's embedded Node
 * (ELECTRON_RUN_AS_NODE=1).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PINNED = {
  node: "22.24.0",
  npm: "10.9.9",
  electron: "45.4.1",
  theia: "1.77.1",
  typescript: "5.9.3",
};

const observed = {
  node: process.versions.node,
  npm: npmVersion(),
  electron: readVersion("electron"),
  theia: readVersion("@theia/core"),
  typescript: readVersion("typescript"),
};

const checks = {
  nodePinned: observed.node === PINNED.node,
  npmPinned: observed.npm === PINNED.npm,
  electronPinned: observed.electron === PINNED.electron,
  theiaPinned: observed.theia === PINNED.theia,
  typescriptPinned: observed.typescript === PINNED.typescript,
  extensionCompiled: fs.existsSync(path.resolve("packages", "ade-shell", "lib", "common", "rpc.js")),
  staleTestRuntimeAbsent: !fs.existsSync(path.resolve("test-runtime")),
  runtimeSidecarPresent: fs.existsSync(
    path.resolve("resources", "runtime", "runtime-host", "dist", "bin", "sidecar.js"),
  ),
  runtimeCompositionPresent: fs.existsSync(
    path.resolve("resources", "runtime", "skeleton-composition", "dist", "index.js"),
  ),
};

const ok = checks.nodePinned && checks.npmPinned && checks.electronPinned && checks.theiaPinned;
const report = {
  checkedAt: new Date().toISOString(),
  pinned: PINNED,
  observed,
  checks,
  ok,
  note:
    "The runtime sidecar is exercised with Electron's embedded Node in the packaged smoke tests. " +
    "There is no test runtime; the product package requires resources/runtime/runtime-host/dist/bin/sidecar.js " +
    "and resources/runtime/skeleton-composition/dist/index.js, hash-bound by resources/runtime/manifest.json.",
};
console.log(JSON.stringify(report, undefined, 2));
process.exit(ok ? 0 : 1);

function readVersion(name) {
  try {
    const file = path.resolve("node_modules", name, "package.json");
    return JSON.parse(fs.readFileSync(file, "utf8")).version;
  } catch {
    return null;
  }
}

function npmVersion() {
  const agent = process.env.npm_config_user_agent ?? "";
  const match = /\bnpm\/(\d+\.\d+\.\d+)\b/.exec(agent);
  if (match) return match[1];
  // `npm run` exposes the CLI entry; use the same Node process.
  const cli = process.env.npm_execpath;
  if (!cli) return null;
  const result = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}
