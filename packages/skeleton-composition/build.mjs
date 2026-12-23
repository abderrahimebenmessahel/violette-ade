/**
 * Build the real composition to plain JavaScript.
 *
 * Two artifacts, both self-contained:
 *
 *   dist/index.js     `createRuntimeComposition(config)` for the A3 sidecar.
 *                     The frozen contracts source and all A1-A4 workspace code
 *                     are compiled in; the sidecar never loads TypeScript and
 *                     never relies on Node type stripping.
 *
 *   dist/a6/index.js  the A6 `createComposition()` surface and ConformanceTarget.
 *                     It additionally carries the conformance kit's crash signal
 *                     and target types; it is a verification artifact, not the
 *                     production sidecar entry.
 *
 * `tsc` emits declarations only; esbuild emits the runtime bundles.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const tsc = require.resolve("typescript/bin/tsc");
const esbuild = join(packageRoot, "node_modules", "esbuild", "bin", "esbuild");

function run(command, args) {
  execFileSync(command, args, { cwd: packageRoot, stdio: "inherit" });
}

function runTsc(project) {
  run(process.execPath, [tsc, "-p", project]);
}

rmSync(join(packageRoot, "dist"), { recursive: true, force: true });

// Declarations for both entries. The typecheck config maps @violette/* to
// package sources, which is what produces a declaration tree independent of
// the order in which sibling workspaces happened to build.
runTsc("tsconfig.build.json");

// The normal bundle never enables the deterministic E2E provider. The
// explicitly designated E2E bundle is a separate artifact; it is never staged
// into the normal production package.
rmSync(join(packageRoot, "dist-e2e"), { recursive: true, force: true });
for (const [entry, output, extra] of [
  ["src/index.ts", "dist/index.js", ["--define:__VIOLETTE_E2E_PROVIDER__=false"]],
  ["src/index.e2e.ts", "dist-e2e/index.js", ["--define:__VIOLETTE_E2E_PROVIDER__=true"]],
  [
    "src/a6/index.ts",
    "dist/a6/index.js",
    ["--external:@violette/conformance", "--define:__VIOLETTE_E2E_PROVIDER__=false"],
  ],
]) {
  mkdirSync(dirname(join(packageRoot, output)), { recursive: true });
  run(process.execPath, [
    esbuild,
    entry,
    "--bundle",
    "--format=esm",
    "--platform=node",
    "--target=node22",
    `--outfile=${output}`,
    "--sourcemap",
    "--log-level=warning",
    ...extra,
  ]);
}

const packageMarker = `${JSON.stringify(
  {
    name: "@violette/skeleton-composition",
    version: "0.1.0",
    private: true,
    type: "module",
    exports: {
      ".": "./index.js",
      "./a6": "./a6/index.js",
    },
  },
  null,
  2,
)}\n`;

// A package marker so a bare path import of the directory is unambiguous. The
// sidecar uses the file path, not the package name.
writeFileSync(join(packageRoot, "dist", "package.json"), packageMarker, "utf8");
writeFileSync(
  join(packageRoot, "dist-e2e", "package.json"),
  packageMarker,
  "utf8",
);
