#!/usr/bin/env node
/**
 * Compile the M1 multi-task host modules (apps/ade/packages/ade-shell/src/node)
 * for the MT-01..MT-17 verification suite in tests/.
 *
 * The host is commonjs and depends on built @violette/* workspace packages; the
 * verification test package is ESM. The compiled copy lives under
 * tests/host-build (gitignored) with its own package.json so ESM tests load it
 * through createRequire. No product source is copied or modified.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testsDir = path.join(root, "tests");
const outDir = path.join(testsDir, "host-build");
const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
const config = path.join(testsDir, "tsconfig.host.json");

if (!existsSync(tsc)) {
  console.error(`typescript compiler not found at ${tsc}; run npm install at the workspace root`);
  process.exit(2);
}
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, "package.json"), `${JSON.stringify({ type: "commonjs" }, null, 2)}\n`, "utf8");
const result = spawnSync(process.execPath, [tsc, "-p", config], {
  cwd: root,
  stdio: "inherit",
  shell: false,
  windowsHide: true,
});
if (result.error !== undefined) {
  console.error(`host test build failed to start: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
