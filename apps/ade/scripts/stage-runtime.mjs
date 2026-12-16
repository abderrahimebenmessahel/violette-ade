#!/usr/bin/env node
/**
 * Stage the real A1–A4 runtime into the application's packaged resources.
 *
 * Sources (repository layout):
 *   packages/runtime-host/dist              -> resources/runtime/runtime-host/dist
 *   packages/skeleton-composition/dist      -> resources/runtime/skeleton-composition/dist
 *   packages/skeleton-composition/dist-e2e  -> the same packaged path, only with --e2e
 *
 * The packaged paths mirror the documented production paths:
 *   resources/runtime/runtime-host/dist/bin/sidecar.js
 *   resources/runtime/skeleton-composition/dist/index.js
 *   resources/runtime/manifest.json
 *
 * The normal build stages the normal composition, which contains no
 * deterministic provider. `--e2e` stages the explicitly designated E2E bundle;
 * it is never used by the normal production build. The manifest records the
 * variant and the exact staged artefact hashes.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repoRoot = path.resolve(appRoot, "..", "..");
const resourcesRoot = path.join(appRoot, "resources", "runtime");
const e2e = process.argv.includes("--e2e");

const sources = {
  "runtime-host": path.join(repoRoot, "packages", "runtime-host", "dist"),
  "skeleton-composition": path.join(
    repoRoot,
    "packages",
    "skeleton-composition",
    e2e ? "dist-e2e" : "dist",
  ),
};
const required = {
  sidecar: path.join(resourcesRoot, "runtime-host", "dist", "bin", "sidecar.js"),
  composition: path.join(resourcesRoot, "skeleton-composition", "dist", "index.js"),
};

for (const [name, source] of Object.entries(sources)) {
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    console.error(
      `Missing built runtime package: ${source}\nRun "npm run build" at the repository root first.`,
    );
    process.exit(2);
  }
  void name;
}

rmSync(resourcesRoot, { recursive: true, force: true });
mkdirSync(path.join(resourcesRoot, "runtime-host"), { recursive: true });
mkdirSync(path.join(resourcesRoot, "skeleton-composition"), { recursive: true });

cpSync(sources["runtime-host"], path.join(resourcesRoot, "runtime-host", "dist"), {
  recursive: true,
});
// Only the product entry of the composition is staged. `dist/a6/index.js` is
// the A6 verification surface and is not part of the product package.
mkdirSync(path.join(resourcesRoot, "skeleton-composition", "dist"), { recursive: true });
for (const file of ["index.js", "package.json"]) {
  const from = path.join(sources["skeleton-composition"], file);
  if (!existsSync(from)) {
    console.error(`Staged composition is missing ${file} at ${from}`);
    process.exit(3);
  }
  cpSync(from, path.join(resourcesRoot, "skeleton-composition", "dist", file));
}

for (const [label, file] of Object.entries(required)) {
  if (!existsSync(file)) {
    console.error(`Staged ${label} is missing at ${file}`);
    process.exit(3);
  }
}

const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const relative = file => path.relative(appRoot, file).split(path.sep).join("/");
const manifestPath = path.join(resourcesRoot, "manifest.json");
const manifest = {
  generatedAt: new Date().toISOString(),
  nodeVersion: process.version,
  variant: e2e ? "e2e" : "production",
  sidecar: {
    path: relative(required.sidecar),
    sha256: digest(required.sidecar),
    bytes: statSync(required.sidecar).size,
  },
  composition: {
    path: relative(required.composition),
    sha256: digest(required.composition),
    bytes: statSync(required.composition).size,
  },
  manifest: {
    path: relative(manifestPath),
  },
};
writeFileSync(
  manifestPath,
  `${JSON.stringify(manifest, undefined, 2)}\n`,
  "utf8",
);
console.log(
  `staged ${manifest.variant} runtime: sidecar ${manifest.sidecar.sha256.slice(0, 12)} ` +
    `(${manifest.sidecar.bytes} B), composition ${manifest.composition.sha256.slice(0, 12)} ` +
    `(${manifest.composition.bytes} B)`,
);
