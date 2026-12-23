import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const repoRoot = process.cwd();
const adapterRoot = path.join(repoRoot, "packages", "mcp-adapter");

function read(relative: string): string {
  return readFileSync(path.join(repoRoot, relative), "utf8");
}

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

test("MCP adapter is a thin Automation API client and never imports runtime or Canon internals", () => {
  const manifest = JSON.parse(read("packages/mcp-adapter/package.json")) as {
    bin?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(manifest.bin?.["violette-mcp"], "./dist/bin.js");
  assert.equal(manifest.dependencies?.["@modelcontextprotocol/sdk"], "1.32.3");
  assert.equal(manifest.dependencies?.["@violette/automation-api"], "file:../automation-api");
  assert.deepEqual(
    Object.keys(manifest.dependencies ?? {}).sort(),
    ["@modelcontextprotocol/sdk", "@violette/automation-api"],
  );

  const files = [
    "packages/mcp-adapter/src/automation.ts",
    "packages/mcp-adapter/src/bin.ts",
    "packages/mcp-adapter/src/config.ts",
    "packages/mcp-adapter/src/index.ts",
    "packages/mcp-adapter/src/server.ts",
    "packages/mcp-adapter/src/tools.ts",
    "packages/mcp-adapter/src/validate.ts",
  ];
  for (const relative of files) {
    assert.equal(existsSync(path.join(repoRoot, relative)), true, `${relative} must exist`);
    const text = stripComments(read(relative));
    assert.equal(
      /(?:from|require\(|import\()\s*["'][^"']*(?:runtime-core|runtime-host|skeleton-composition|@violette\/execution|@violette\/canon|@violette\/contracts)["']/i.test(
        text,
      ),
      false,
      `${relative} must not import runtime/Canon/contracts internals`,
    );
    assert.equal(/\bRuntimeCore\b/.test(text), false, `${relative} must not reference RuntimeCore`);
    assert.equal(/\bnet\b/.test(text), false, `${relative} must not open a TCP/IPC listener directly`);
    assert.equal(/\.listen\s*\(/.test(text), false, `${relative} must not create a server socket`);
    assert.equal(
      /createConnection\s*\(/.test(text),
      false,
      `${relative} must connect only through AutomationClient`,
    );
    assert.equal(
      /--token/.test(text) && !/not accepted|no `--token`|no `--token`/i.test(text),
      false,
      `${relative} must not implement a token argument`,
    );
  }
});

test("MCP adapter is a developer/automation package not shipped in the desktop app", () => {
  const appManifest = read("apps/ade/package.json");
  const appLock = read("apps/ade/package-lock.json");
  const shellManifestPath = path.join(repoRoot, "apps", "ade", "packages", "ade-shell", "package.json");
  const shellManifest = existsSync(shellManifestPath) ? readFileSync(shellManifestPath, "utf8") : "";
  for (const [label, text] of [
    ["apps/ade/package.json", appManifest],
    ["apps/ade/package-lock.json", appLock],
    ["apps/ade/packages/ade-shell/package.json", shellManifest],
  ] as const) {
    assert.equal(
      text.includes("@violette/mcp-adapter"),
      false,
      `${label} must not depend on or package @violette/mcp-adapter`,
    );
  }
  const packageReadme = read("packages/mcp-adapter/DEPENDENCY_LICENSE_INVENTORY.md");
  assert.match(packageReadme, /not\s+shipped inside the Violette ADE desktop application/i);
});
