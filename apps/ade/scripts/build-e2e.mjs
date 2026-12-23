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
 * with VIOLETTE_E2E=1 and a VIOLETTE_E2E_ROOT.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packageRoot = path.join(appRoot, "packages", "ade-shell");
const flagFile = path.join(packageRoot, "src", "common", "e2e-build.ts");
const templateRoot = path.join(packageRoot, "e2e");
const original = readFileSync(flagFile, "utf8");
if (!/export const E2E_BUILD = false;/.test(original)) {
  console.error(`${flagFile} does not contain the committed E2E_BUILD = false marker`);
  process.exit(2);
}

const e2eFiles = [
  "common/e2e-build.ts",
  "browser/e2e-control.ts",
  "browser/e2e-contribution.ts",
  "node/e2e/control.ts",
  "node/automation/e2e-control.ts",
];
const originals = new Map();
for (const relative of e2eFiles) {
  const target = path.join(packageRoot, "src", relative);
  if (existsSync(target)) {
    originals.set(target, readFileSync(target, "utf8"));
  } else {
    originals.set(target, null);
  }
}

function run(executable, args, env = process.env) {
  const result = spawnSync(executable, args, { cwd: appRoot, stdio: "inherit", env });
  return result.status ?? 1;
}

function restoreSources() {
  for (const [target, content] of originals) {
    if (content === null) {
      rmSync(target, { force: true });
    } else {
      writeFileSync(target, content, "utf8");
    }
  }
}

let status = 1;
try {
  for (const relative of e2eFiles) {
    const target = path.join(packageRoot, "src", relative);
    const template = path.join(templateRoot, relative);
    if (!existsSync(template)) {
      console.error(`missing E2E build template: ${template}`);
      process.exit(2);
    }
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(template, target);
  }
  const copiedFlag = readFileSync(flagFile, "utf8");
  writeFileSync(
    flagFile,
    copiedFlag.replace("E2E_BUILD = false", "E2E_BUILD = true"),
    "utf8",
  );
  // Remove the previous compile output so no normal-build stub survives in the
  // E2E package.
  rmSync(path.join(appRoot, "lib"), { recursive: true, force: true });
  rmSync(path.join(packageRoot, "lib"), { recursive: true, force: true });
  status = run(process.execPath, [path.join(appRoot, "scripts", "stage-runtime.mjs"), "--e2e"]);
  if (status === 0) {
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
} finally {
  restoreSources();
}
process.exit(status);
