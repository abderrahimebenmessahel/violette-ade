/**
 * Build the runtime host to plain JavaScript.
 *
 * `dist/` must be runnable by a stock Node (and by Electron's embedded Node via
 * ELECTRON_RUN_AS_NODE=1) without TypeScript type stripping. The frozen
 * contracts package ships TypeScript source by design, so this build compiles
 * the exact frozen sources into `dist/node_modules/@violette/contracts` and
 * writes the tiny package manifest that makes `@violette/contracts` resolve
 * there. The frozen package is read, never modified.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const contractsManifestPath = join(
  packageRoot,
  "dist",
  "node_modules",
  "@violette",
  "contracts",
  "package.json",
);

function runTsc(project) {
  execFileSync(process.execPath, [tsc, "-p", project], {
    cwd: packageRoot,
    stdio: "inherit",
  });
}

rmSync(join(packageRoot, "dist"), { recursive: true, force: true });
runTsc("tsconfig.build.json");
runTsc("tsconfig.contracts.json");

mkdirSync(dirname(contractsManifestPath), { recursive: true });
writeFileSync(
  contractsManifestPath,
  `${JSON.stringify(
    {
      name: "@violette/contracts",
      version: "2.0.0",
      private: true,
      type: "module",
      // Self-contained compiled copy of the frozen source. Never published.
      exports: { ".": "./src/index.js" },
    },
    null,
    2,
  )}\n`,
  "utf8",
);
