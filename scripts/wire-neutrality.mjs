#!/usr/bin/env node
/**
 * MT-17 wire-neutrality gate.
 *
 * Compares the frozen wire surface (contracts schemas/catalogs, conformance
 * packages, docs/contracts) against tests/fixtures/wire-neutrality-baseline.json.
 * Exit code 0 only when every frozen file is byte-identical to the baseline.
 *
 * Usage:
 *   node scripts/wire-neutrality.mjs                 # check (CI)
 *   node scripts/wire-neutrality.mjs --write-baseline # regenerate baseline
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const modulePath = path.join(root, "packages", "verification", "dist", "wire-neutrality.js");

if (!existsSync(modulePath)) {
  // Building only the verification workspace is enough for this gate; avoid a
  // full workspace build when it has not run yet.
  const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
  if (existsSync(tsc)) {
    spawnSync(process.execPath, [tsc, "-p", path.join(root, "packages", "verification", "tsconfig.json")], {
      cwd: root,
      stdio: "inherit",
      shell: false,
    });
  }
}
const mod = await import(pathToFileURL(modulePath).href);
if (process.argv.includes("--write-baseline")) {
  const file = mod.writeWireNeutralityBaseline(root);
  process.stdout.write(`wire-neutrality baseline written: ${path.relative(root, file)}\n`);
  process.exit(0);
}
const result = mod.checkWireNeutrality(root);
process.stdout.write(`${result.ok ? "PASS" : "FAIL"} ${result.message}\n`);
if (!result.ok) {
  for (const difference of result.differences) {
    process.stdout.write(`  ${difference.kind}: ${difference.path}\n`);
  }
  process.exit(1);
}
