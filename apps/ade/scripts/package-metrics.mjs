#!/usr/bin/env node
/**
 * Unsigned package size and file metrics. Reports what the artifact is; it does
 * not claim a reproducible rebuild.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const unpacked = path.resolve("dist-release2", "win-unpacked");
if (!fs.existsSync(unpacked)) {
  console.error(`Unpacked package not found: ${unpacked}`);
  process.exit(2);
}
const exe = path.join(unpacked, "Violette ADE.exe");
const asar = path.join(unpacked, "resources", "app.asar");
const files = walk(unpacked);
const report = {
  measuredAt: new Date().toISOString(),
  executable: fs.existsSync(exe)
    ? { path: exe, bytes: fs.statSync(exe).size, sha256: sha256(exe) }
    : null,
  appAsar: fs.existsSync(asar) ? { path: asar, bytes: fs.statSync(asar).size } : null,
  unpackedBytes: files.reduce((total, file) => total + fs.statSync(file).size, 0),
  fileCount: files.length,
  nativeAddons: [
    "drivelist",
    "native-keymap",
    "keytar",
    "node-pty",
  ].map(name => ({
    name,
    present: files.some(file => file.includes(`${path.sep}${name}${path.sep}`)),
  })),
  note: "Sizes are from this host build. Native addons were not recompiled here unless prepare:native ran.",
};
console.log(JSON.stringify(report, undefined, 2));
fs.writeFileSync(
  path.resolve("dist-release2", "package-metrics.json"),
  `${JSON.stringify(report, undefined, 2)}\n`,
  "utf8",
);

function walk(directory) {
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...walk(full));
    else result.push(full);
  }
  return result;
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
