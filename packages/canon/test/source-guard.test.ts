import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

interface SourceFile {
  path: string;
  text: string;
}

const sourceRoots = [
  fileURLToPath(new URL("../src", import.meta.url)),
  fileURLToPath(new URL("../../compile/src", import.meta.url)),
  fileURLToPath(new URL("../../blob-store/src", import.meta.url)),
];

const forbiddenModules = [
  "node:http",
  "node:https",
  "node:net",
  "node:tls",
  "node:dgram",
  "node:dns",
  "node:child_process",
  "undici",
  "axios",
  "node-fetch",
  "got",
  "request",
];

async function collect(root: string): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collect(full)));
    } else if (/\.(?:ts|mts|cts|js|mjs)$/.test(entry.name)) {
      files.push({ path: full, text: await readFile(full, "utf8") });
    }
  }
  return files;
}

function violations(files: readonly SourceFile[]): string[] {
  const found: string[] = [];
  for (const file of files) {
    const lines = file.text.split("\n");
    for (const [index, line] of lines.entries()) {
      const location = `${file.path}:${index + 1}`;
      const specifier =
        /\bfrom\s*["']([^"']+)["']/.exec(line)?.[1] ??
        /\brequire\s*\(\s*["']([^"']+)["']/.exec(line)?.[1] ??
        /\bimport\s*\(\s*["']([^"']+)["']/.exec(line)?.[1];
      if (specifier !== undefined) {
        if (forbiddenModules.some((entry) => specifier === entry || specifier.startsWith(`${entry}/`))) {
          found.push(`${location}: forbidden module ${specifier}`);
        }
        if (
          specifier.includes("polycode-reference") ||
          specifier.includes("vendor/polycode") ||
          specifier.includes("@theia/")
        ) {
          found.push(`${location}: forbidden reference import ${specifier}`);
        }
      }
      if (/\bfetch\s*\(/.test(line)) found.push(`${location}: network global fetch`);
      if (/\bprocess\.env\b/.test(line)) found.push(`${location}: environment read`);
      if (
        /\b(?:execSync|spawnSync|execFileSync)\s*\(/.test(line) ||
        /\bchild_process\b/.test(line)
      ) {
        found.push(`${location}: shell/process execution`);
      }
    }
  }
  return found;
}

test("A2 production sources contain no vendor, network, environment, or shell access", async () => {
  const files: SourceFile[] = [];
  for (const root of sourceRoots) files.push(...(await collect(root)));
  assert.ok(files.length >= 6, "the scan must not silently scan nothing");
  assert.deepEqual(violations(files), []);
});

test("the guard detects each forbidden pattern in synthetic source", () => {
  const synthetic = [
    ['import http from "node', ':http";'].join(""),
    ["const response = await ", "fetch", "(url);"].join(""),
    ["const key = process.", "env.OPENAI_API_KEY;"].join(""),
    ["const shell = ", ["child", "process"].join("_"), ";"].join(""),
    ['import { x } from "vendor/', 'polycode-reference/lib/canon.mjs";'].join(""),
  ].join("\n");
  const found = violations([{ path: "synthetic.ts", text: synthetic }]);
  assert.equal(found.length >= 4, true);
});
