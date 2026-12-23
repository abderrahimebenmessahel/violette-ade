// Production build: compile the runtime-core sources and the frozen
// @violette/contracts TypeScript sources they import into one JavaScript
// module, then emit the public type declarations with tsc.
//
// The contracts package ships TypeScript source and the production toolchain
// is Node 22.24.0 (and Electron's embedded Node), which does not run .ts
// files. Bundling the frozen sources (unmodified) is how this package obeys
// "compile TypeScript to JavaScript; do not rely on Node type stripping".
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));

await build({
  entryPoints: [join(here, "src", "index.ts")],
  outfile: join(here, "dist", "index.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  legalComments: "none",
  // Only Node built-ins stay external. @violette/contracts is inlined so the
  // packaged runtime never resolves a TypeScript entry point.
  external: ["node:*"],
  logLevel: "warning",
});

execFileSync(process.execPath, [createRequire(import.meta.url).resolve("typescript/bin/tsc"), "-p", join(here, "tsconfig.json")], {
  stdio: "inherit",
});

// TypeScript 5.8 keeps `.ts` specifiers in emitted declarations even with
// rewriteRelativeImportExtensions. Consumers compile without
// allowImportingTsExtensions, so normalize declaration specifiers to `.js`.
import { readdir, readFile, writeFile } from "node:fs/promises";

async function rewriteDeclarations(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await rewriteDeclarations(full);
      continue;
    }
    if (!entry.name.endsWith(".d.ts")) continue;
    const text = await readFile(full, "utf8");
    const rewritten = text.replace(/from "(\.{1,2}\/[^"]+)\.ts"/g, 'from "$1.js"');
    if (rewritten !== text) await writeFile(full, rewritten, "utf8");
  }
}

await rewriteDeclarations(join(here, "dist"));

