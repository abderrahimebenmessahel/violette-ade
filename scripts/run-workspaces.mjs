#!/usr/bin/env node
/**
 * Runs one npm script in every workspace, in local dependency order.
 *
 * Discovery follows the root package.json `workspaces` globs, so a package that
 * does not exist yet is simply absent. Nothing in this script names A1-A5.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = process.argv[2];
if (script === undefined) {
  console.error("usage: node scripts/run-workspaces.mjs <script>");
  process.exit(2);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function expandPatterns(patterns) {
  const directories = new Set();
  for (const pattern of patterns) {
    if (!pattern.includes("*")) {
      directories.add(path.resolve(root, pattern));
      continue;
    }
    const star = pattern.indexOf("*");
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    const base = path.resolve(root, prefix);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (suffix.length > 0 && !entry.name.endsWith(suffix.replace(/^\//, ""))) continue;
      directories.add(path.join(base, entry.name));
    }
  }
  return [...directories];
}

const rootJson = readJson(path.join(root, "package.json"));
const workspaces = expandPatterns(rootJson.workspaces ?? [])
  .filter((directory) => existsSync(path.join(directory, "package.json")))
  .map((directory) => {
    const manifest = readJson(path.join(directory, "package.json"));
    return {
      directory,
      manifest,
      name: manifest.name,
      relativeDir: path.relative(root, directory).split(path.sep).join("/"),
      scripts:
        typeof manifest.scripts === "object" && manifest.scripts !== null
          ? manifest.scripts
          : {},
    };
  })
  .filter((entry) => typeof entry.name === "string");

const byName = new Map(workspaces.map((entry) => [entry.name, entry]));

/** Local dependency edges: dependency -> dependent. */
function localDependencies(entry) {
  const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  const names = [];
  for (const field of fields) {
    const values = entry.manifest[field];
    if (values === undefined || values === null || typeof values !== "object") continue;
    for (const name of Object.keys(values)) {
      if (name !== entry.name && byName.has(name)) names.push(name);
    }
  }
  return names;
}

const order = [];
const visiting = new Set();
const visited = new Set();
function visit(name, chain) {
  if (visited.has(name)) return;
  if (visiting.has(name)) {
    throw new Error(`workspace dependency cycle: ${[...chain, name].join(" -> ")}`);
  }
  visiting.add(name);
  const entry = byName.get(name);
  if (entry !== undefined) {
    for (const dependency of localDependencies(entry)) visit(dependency, [...chain, name]);
  }
  visiting.delete(name);
  visited.add(name);
  order.push(name);
}
for (const entry of workspaces) visit(entry.name, []);

const npmCli =
  process.env.npm_execpath ??
  path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");

for (const name of order) {
  const entry = byName.get(name);
  if (
    script === "package" &&
    entry !== undefined &&
    entry.relativeDir.startsWith("apps/") &&
    entry.scripts.package === undefined
  ) {
    console.error(
      `[workspaces] ${name} is an app but has no "package" script; packaged E2E cannot pass by omission`,
    );
    process.exit(1);
  }
  const result = spawnSync(
    process.execPath,
    [npmCli, "run", script, "--workspace", name, "--if-present"],
    { cwd: root, stdio: "inherit", shell: false, windowsHide: true, env: process.env },
  );
  if (result.error !== undefined) {
    console.error(`could not run ${script} in ${name}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
process.stdout.write(`[workspaces] ${script}: ${order.length} workspace(s), order: ${order.join(", ")}\n`);
