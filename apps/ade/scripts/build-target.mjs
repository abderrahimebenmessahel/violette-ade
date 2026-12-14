#!/usr/bin/env node
/**
 * Builds the Theia Electron target. The extension is compiled separately by
 * `npm run build:extension` so each step fails independently.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const mode = process.argv[2] === "production" ? "production" : "development";
const target = process.argv[3] === "browser" ? "browser" : "electron";
const cli = path.resolve("node_modules", "@theia", "cli", "bin", "theia.js");
if (!fs.existsSync(cli)) {
  console.error(`Theia CLI not found at ${cli}. Run npm ci first.`);
  process.exit(2);
}
const env = {
  ...process.env,
  NODE_ENV: mode === "production" ? "production" : "development",
  THEIA_BUILD_MODE: mode,
};
const result = spawnSync(
  process.execPath,
  [cli, "build", "--mode", mode, "--target", target],
  { stdio: "inherit", env, shell: false },
);
process.exit(result.status ?? 1);
