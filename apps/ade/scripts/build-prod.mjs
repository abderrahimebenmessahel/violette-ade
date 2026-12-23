#!/usr/bin/env node
/**
 * Build the normal (non-E2E) production bundle.
 *
 * `E2E_BUILD` must be false in the committed source. This script asserts that,
 * stages the real runtime resources, and builds the Theia Electron target. The
 * packaged E2E check verifies that a build made this way never exposes
 * `window.__violetteE2E`.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packageRoot = path.join(appRoot, "packages", "ade-shell");
const flagFile = path.join(packageRoot, "src", "common", "e2e-build.ts");
const source = readFileSync(flagFile, "utf8");
if (!/export const E2E_BUILD = false;/.test(source)) {
  console.error(
    "Refusing a normal build: E2E_BUILD is not the committed false value. " +
      "Use `npm run build:e2e` for a designated E2E build.",
  );
  process.exit(2);
}

function run(executable, args, env = process.env) {
  const result = spawnSync(executable, args, { cwd: appRoot, stdio: "inherit", env });
  return result.status ?? 1;
}

let status = run(process.execPath, [path.join(appRoot, "scripts", "stage-runtime.mjs")]);
if (status === 0) {
  // Remove any output produced by a prior E2E build. The normal package is
  // rebuilt from the committed stubs only and cannot retain E2E modules.
  rmSync(path.join(appRoot, "lib"), { recursive: true, force: true });
  rmSync(path.join(packageRoot, "lib"), { recursive: true, force: true });
  status = run(process.execPath, [
    path.join(appRoot, "node_modules", "typescript", "bin", "tsc"),
    "-p",
    path.join(packageRoot, "tsconfig.json"),
  ]);
}
if (status === 0) {
  status = run(
    process.execPath,
    [path.join(appRoot, "scripts", "build-target.mjs"), "production", "electron"],
    { ...process.env, NODE_ENV: "production", THEIA_BUILD_MODE: "production" },
  );
}
process.exit(status);
