import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const sourceRoot = fileURLToPath(new URL("../../src", import.meta.url));

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(path)));
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(path);
  }
  return files;
}

test("execution sources contain no shell, process creation, dynamic evaluation, or network import", async () => {
  const files = await sourceFiles(sourceRoot);
  assert.ok(files.length > 0, "source scan must see the package sources");
  const forbidden: ReadonlyArray<{ name: string; pattern: RegExp }> = [
    { name: "child_process", pattern: /child_process/ },
    { name: "spawn", pattern: /\bspawn\s*\(/ },
    { name: "exec", pattern: /\bexec\s*\(/ },
    { name: "execFile", pattern: /\bexecFile\s*\(/ },
    { name: "eval", pattern: /\beval\s*\(/ },
    { name: "Function constructor", pattern: /new\s+Function\s*\(/ },
    { name: "http", pattern: /["']node:http["']/ },
    { name: "https", pattern: /["']node:https["']/ },
    { name: "net", pattern: /["']node:net["']/ },
    { name: "tls", pattern: /["']node:tls["']/ },
    { name: "dgram", pattern: /["']node:dgram["']/ },
    { name: "fetch", pattern: /\bfetch\s*\(/ },
  ];

  const violations: string[] = [];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    for (const rule of forbidden) {
      if (rule.pattern.test(text)) violations.push(`${file}: ${rule.name}`);
    }
  }
  assert.deepEqual(violations, [], "no shell/process/network surface is permitted");
});
