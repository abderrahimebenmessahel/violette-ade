#!/usr/bin/env node
/**
 * Clean install: exact toolchain -> remove dependencies/build output -> npm ci.
 * This is the only command that may delete node_modules.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkToolchain } from "./toolchain.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = checkToolchain();
if (!check.ok) {
  console.error(`toolchain mismatch: ${check.problems.join("; ")}`);
  process.exit(2);
}
if (!existsSync(path.join(root, "package-lock.json"))) {
  console.error("package-lock.json is missing; run `npm install` once to generate it before clean:install.");
  process.exit(2);
}

const clean = spawnSync(process.execPath, [path.join(root, "scripts", "clean.mjs"), "--deps"], {
  stdio: "inherit",
  shell: false,
  windowsHide: true,
});
if (clean.status !== 0) process.exit(clean.status ?? 1);

const npmCli =
  process.env.npm_execpath ??
  path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const install = spawnSync(
  process.execPath,
  [npmCli, "ci", "--no-audit", "--no-fund"],
  { cwd: root, stdio: "inherit", shell: false, windowsHide: true, env: process.env },
);
process.exit(install.status ?? 1);
