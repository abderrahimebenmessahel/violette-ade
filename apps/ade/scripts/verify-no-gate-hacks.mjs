#!/usr/bin/env node
/**
 * Reject gate-only environment hacks from the application.
 *
 * Prohibited in the normal application path: a global Module._load patch, a
 * fake native binary, a drivelist shim, the gate prebuilt-fallback variable,
 * and a default fake runtime. The test runtime is allowed only under
 * `test-runtime/` and is never referenced from `packages/ade-shell/src`.
 */
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const sourceRoots = [
  path.join(root, "packages", "ade-shell", "src"),
  path.join(root, "scripts"),
];
const forbidden = [
  ["module-load-patch", ["Module", "._load"].join("")],
  ["gate-prebuilt-fallback", ["NOVA", "_GATE_ALLOW_PREBUILT"].join("")],
  ["native-shim", ["drivelist", "shim"].join("-")],
  ["fake-native-binary", ["fake", "native", "binary"].join(" ")],
];
const findings = [];
for (const sourceRoot of sourceRoots) {
  for (const file of walk(sourceRoot)) {
    if (file.endsWith("verify-no-gate-hacks.mjs")) continue;
    const text = stripComments(fs.readFileSync(file, "utf8"));
    for (const [id, needle] of forbidden) {
      if (text.includes(needle)) {
        findings.push({ file: path.relative(root, file), id, needle });
      }
    }
  }
}

const srcText = walk(path.join(root, "packages", "ade-shell", "src"))
  .map(file => stripComments(fs.readFileSync(file, "utf8")))
  .join("\n");
if (/test-runtime[\\/]|novaade-test-runtime/.test(srcText)) {
  findings.push({
    id: "test-runtime-referenced-from-src",
    file: "packages/ade-shell/src",
    needle: "test-runtime path",
  });
}
if (/NOVA_GATE_/.test(srcText)) {
  findings.push({
    id: "gate-environment-variable",
    file: "packages/ade-shell/src",
    needle: "NOVA_GATE_",
  });
}

const addons = [
  path.resolve("node_modules", "drivelist", "build", "Release", "drivelist.node"),
  path.resolve("node_modules", "native-keymap", "build", "Release", "keymapping.node"),
  path.resolve("node_modules", "@theia", "ffmpeg", "build", "Release", "ffmpeg.node"),
  path.resolve("node_modules", "keytar", "build", "Release", "keytar.node"),
];
const native = addons.map(file => ({
  file: path.relative(root, file),
  present: isPe(file),
}));
for (const addon of native) {
  if (!addon.present) {
    findings.push({ id: "native-addon-not-pe", file: addon.file });
  }
}

const report = {
  checkedAt: new Date().toISOString(),
  sourceRoots: sourceRoots.map(sourceRoot => path.relative(root, sourceRoot)),
  native,
  findings,
  ok: findings.length === 0,
  note:
    "This scans source text and PE headers. It cannot prove every dynamic loading path is clean.",
};
console.log(JSON.stringify(report, undefined, 2));
process.exit(report.ok ? 0 : 1);

function walk(directory) {
  if (!fs.existsSync(directory)) return [];
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "lib" || entry.name === "lib-test") continue;
      result.push(...walk(full));
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
      result.push(full);
    }
  }
  return result;
}

function isPe(file) {
  try {
    const fd = fs.openSync(file, "r");
    const header = Buffer.alloc(2);
    fs.readSync(fd, header, 0, 2, 0);
    fs.closeSync(fd);
    return header.toString("latin1") === "MZ";
  } catch {
    return false;
  }
}

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}
