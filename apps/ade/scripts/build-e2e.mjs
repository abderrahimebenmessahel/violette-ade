#!/usr/bin/env node
/**
 * Build the explicitly designated E2E package.
 *
 * It flips the compile-time constant `E2E_BUILD` to true, stages the real
 * runtime resources, compiles the extension, builds the Theia Electron target,
 * and then restores the committed `false`. The committed source therefore never
 * claims an E2E build.
 *
 * The surface is additionally gated at runtime: the backend must be launched
 * with NOVAADE_E2E=1 and a NOVAADE_E2E_ROOT.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const flagFile = path.join(appRoot, "packages", "ade-shell", "src", "common", "e2e-build.ts");
const original = readFileSync(flagFile, "utf8");
if (!/export const E2E_BUILD = false;/.test(original)) {
  console.error(`${flagFile} does not contain the committed E2E_BUILD = false marker`);
  process.exit(2);
}

function run(executable, args, env = process.env) {
  const result = spawnSync(executable, args, { cwd: appRoot, stdio: "inherit", env });
  return result.status ?? 1;
}

let status = 1;
try {
  writeFileSync(flagFile, original.replace("E2E_BUILD = false", "E2E_BUILD = true"), "utf8");
  status = run(process.execPath, [path.join(appRoot, "scripts", "stage-runtime.mjs")]);
  if (status === 0) {
    status = run(process.execPath, [
      path.join(appRoot, "node_modules", "typescript", "bin", "tsc"),
      "-p",
      path.join(appRoot, "packages", "ade-shell", "tsconfig.json"),
    ]);
  }
  if (status === 0) {
    status = run(
      process.execPath,
      [path.join(appRoot, "scripts", "build-target.mjs"), "production", "electron"],
      { ...process.env, NODE_ENV: "production", THEIA_BUILD_MODE: "production" },
    );
  }
} finally {
  writeFileSync(flagFile, original, "utf8");
}
process.exit(status);
