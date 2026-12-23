/**
 * Build the client SDK to plain JavaScript.
 *
 * Same policy as the runtime host: the frozen contracts source is compiled
 * into `dist/node_modules/@violette/contracts` so the shipped client requires no
 * Node type stripping. The frozen package is read, never modified.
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
      exports: { ".": "./src/index.js" },
    },
    null,
    2,
  )}\n`,
  "utf8",
);
