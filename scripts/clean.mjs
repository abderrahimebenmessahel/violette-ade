#!/usr/bin/env node
/** Removes generated output only. `--deps` also removes installed dependencies. */
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const includeDeps = process.argv.includes("--deps");

function remove(target) {
  if (!existsSync(target)) return;
  rmSync(target, { recursive: true, force: true });
  console.log(`removed ${path.relative(root, target) || "."}`);
}

function workspaceDirectories() {
  const rootJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const results = [];
  for (const pattern of rootJson.workspaces ?? []) {
    if (!pattern.includes("*")) {
      results.push(path.resolve(root, pattern));
      continue;
    }
    const base = path.resolve(root, pattern.slice(0, pattern.indexOf("*")));
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(path.join(base, entry.name, "package.json"))) {
        results.push(path.join(base, entry.name));
      }
    }
  }
  return results;
}

const workspaces = workspaceDirectories();
for (const workspace of workspaces) {
  remove(path.join(workspace, "dist"));
  remove(path.join(workspace, ".tmp"));
  if (includeDeps) remove(path.join(workspace, "node_modules"));
}
remove(path.join(root, "artifacts", "verification", "tmp"));
remove(path.join(root, "artifacts", "verification", ".tmp"));
if (includeDeps) remove(path.join(root, "node_modules"));
