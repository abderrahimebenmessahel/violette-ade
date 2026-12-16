import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

export const EXPECTED_TOOLCHAIN = Object.freeze({ node: "22.24.0", npm: "10.9.9" });

export interface ToolchainCheck {
  ok: boolean;
  node: string;
  npm: string;
  problems: string[];
}

export function currentNpmVersion(): string {
  const execPath = process.env["npm_execpath"];
  if (execPath !== undefined && execPath.length > 0) {
    const result = spawnSync(process.execPath, [execPath, "--version"], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    if (result.status === 0) return String(result.stdout).trim();
  }
  const candidates = [
    path.join(path.dirname(process.execPath), "node_modules", "npm", "package.json"),
    path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "package.json"),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string") return parsed.version;
    } catch {
      // try the next location
    }
  }
  return "unknown";
}

export function checkToolchain(): ToolchainCheck {
  const node = process.versions.node;
  const npm = currentNpmVersion();
  const problems: string[] = [];
  if (node !== EXPECTED_TOOLCHAIN.node) {
    problems.push(`Node is ${node}; expected ${EXPECTED_TOOLCHAIN.node}`);
  }
  if (npm === "unknown") {
    problems.push("npm version could not be determined");
  } else if (npm !== EXPECTED_TOOLCHAIN.npm) {
    problems.push(`npm is ${npm}; expected ${EXPECTED_TOOLCHAIN.npm}`);
  }
  return { ok: problems.length === 0, node, npm, problems };
}
