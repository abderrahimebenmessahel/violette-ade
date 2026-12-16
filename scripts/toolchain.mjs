#!/usr/bin/env node
/**
 * Exact toolchain gate for the A6 workspace.
 *
 * The walking skeleton is pinned to Node 22.24.0 / npm 10.9.9. This script is
 * intentionally exact: a different Node or npm is a FAIL, not a warning. It is
 * also imported by clean-install.mjs and by the verification CLI so the pin is
 * checked once and enforced everywhere.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const EXPECTED = Object.freeze({ node: "22.24.0", npm: "10.9.9" });

/** Resolve the npm CLI and read its version without relying on a shell. */
export function currentNpmVersion() {
  const execPath = process.env.npm_execpath;
  if (execPath !== undefined && execPath.length > 0) {
    const result = spawnSync(process.execPath, [execPath, "--version"], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    if (result.status === 0) return String(result.stdout).trim();
  }
  // Official Node installs ship npm next to the executable. Reading its
  // package.json avoids spawning a .cmd shim (which needs a shell on Windows).
  const candidates = [
    path.join(path.dirname(process.execPath), "node_modules", "npm", "package.json"),
    path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "package.json"),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8"));
      if (typeof parsed.version === "string") return parsed.version;
    } catch {
      // try the next location
    }
  }
  return "unknown";
}

export function checkToolchain() {
  const node = process.versions.node;
  const npm = currentNpmVersion();
  const problems = [];
  if (node !== EXPECTED.node) {
    problems.push(`Node is ${node}; expected ${EXPECTED.node}`);
  }
  if (npm !== EXPECTED.npm && npm !== "unknown") {
    problems.push(`npm is ${npm}; expected ${EXPECTED.npm}`);
  }
  if (npm === "unknown") {
    problems.push("npm version could not be determined");
  }
  return { ok: problems.length === 0, node, npm, problems };
}

function main() {
  const check = checkToolchain();
  const json = process.argv.includes("--json");
  if (json) {
    process.stdout.write(`${JSON.stringify(check, null, 2)}\n`);
  } else if (check.ok) {
    process.stdout.write(`toolchain ok: node ${check.node}, npm ${check.npm}\n`);
  } else {
    process.stderr.write(
      `toolchain mismatch:\n${check.problems.map((problem) => `  - ${problem}`).join("\n")}\n` +
        `Use Node ${EXPECTED.node} (fnm/nvm/nvs) and the npm ${EXPECTED.npm} bundled with it.\n`,
    );
  }
  process.exitCode = check.ok ? 0 : 2;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
