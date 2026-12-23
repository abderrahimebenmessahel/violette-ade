import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TOOL_NAMES, normalizeProjectPath } from "@violette/contracts";
import {
  assertNoSecretLikeStrings,
  findSecretLikeStrings,
  scanSourceFiles,
  scanSourceText,
  type SourceFile,
} from "../src/security/guard.ts";
import { newFakeProvider, newProviderConfig, startRun } from "../src/kit/helpers.ts";
import { referenceTarget } from "../src/reference/target.ts";
import type { ProviderConfig } from "@violette/contracts";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

async function collectSourceFiles(root: string): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectSourceFiles(full)));
    } else if (entry.isFile() && /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(entry.name)) {
      files.push({ path: full, text: await readFile(full, "utf8") });
    }
  }
  return files;
}

test("no vendor imports, network egress, shell, or credential env reads in the contract pack", async () => {
  const files = [
    ...(await collectSourceFiles(join(packageRoot, "..", "contracts", "src"))),
    ...(await collectSourceFiles(join(packageRoot, "src"))),
    ...(await collectSourceFiles(join(packageRoot, "test"))),
  ];
  assert.ok(files.length > 10, "source scan must not silently scan nothing");
  // The scanner's own rule table necessarily contains the forbidden literals
  // it looks for (for example the regex source for the process-spawn module).
  // It is the only file exempted from its own source scan.
  const scanned = files.filter((file) => !file.path.endsWith(join("security", "guard.ts")));
  const violations = scanSourceFiles(scanned);
  assert.deepEqual(violations, [], JSON.stringify(violations, null, 2));
});

test("Compile is pure: no filesystem, clock, environment, or network access", async () => {
  const compilerSource = await readFile(
    join(packageRoot, "src", "reference", "compiler.ts"),
    "utf8",
  );
  for (const forbidden of ["node:fs", "Date.now", "process.env", ["fetch", "("].join("")]) {
    assert.equal(
      compilerSource.includes(forbidden),
      false,
      `Compile must not use ${forbidden}`,
    );
  }
});

test("the static guard detects each forbidden pattern", () => {
  const synthetic = [
    ['import http from "node', ':http";'].join(""),
    ["const response = await ", "fetch", "(url);"].join(""),
    ["const key = process.", "env.OPENAI_API_KEY;"].join(""),
    ["const shell = ", ["child", "process"].join("_"), ";"].join(""),
    ["const key = ", '"sk' + '-' + 'abcdefghijklmnopqrstuvwx"', ";"].join(""),
  ].join("\n");

  const violations = scanSourceText("synthetic.ts", synthetic);
  const kinds = new Set(violations.map((entry) => entry.kind));
  assert.ok(kinds.has("forbidden_import"));
  assert.ok(kinds.has("network_global"));
  assert.ok(kinds.has("env_secret"));
  assert.ok(kinds.has("shell_exec"));
  assert.ok(kinds.has("secret_literal"));
});

test("secret scanning catches synthetic credentials and rejects bash as a tool", () => {
  const syntheticKey = "sk" + "-" + "live_" + "abcdefghijklmnopqrstuvwx";
  assert.ok(findSecretLikeStrings(`token=${syntheticKey}`).length > 0);
  assert.throws(() => assertNoSecretLikeStrings(`token=${syntheticKey}`, "canon"));
  assertNoSecretLikeStrings("ordinary conversation text", "canon");

  assert.deepEqual([...TOOL_NAMES].sort(), ["edit", "read", "write"]);
  assert.equal(TOOL_NAMES.includes("bash" as never), false);
  assert.throws(
    () => normalizeProjectPath("../outside"),
    (error: unknown) => (error as { code?: string }).code === "PATH_ESCAPE",
  );
});

test("provider credentials never enter events or Canon", async () => {
  const syntheticKey = "sk" + "-" + "live_" + "abcdefghijklmnopqrstuvwx";
  const config = { ...newProviderConfig(), apiKey: syntheticKey } as unknown as ProviderConfig;
  const provider = newFakeProvider({ text: "safe output" }, config as never);

  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "violette-secret-"));
  try {
    const system = await referenceTarget.create({ dir });
    try {
      await startRun(system);
      await system.startTurn(provider);
      const serialized = JSON.stringify(await system.events());
      assert.equal(serialized.includes(syntheticKey), false, "raw credential leaked into Canon");
      assert.deepEqual(findSecretLikeStrings(serialized), []);
    } finally {
      await system.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
