import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const normalBundle = path.join(packageRoot, "dist", "index.js");
const e2eBundle = path.join(packageRoot, "dist-e2e", "index.js");

function config(root) {
  const projectRoot = path.join(root, "project");
  const storageRoot = path.join(root, "storage");
  const canonDir = path.join(storageRoot, "canon");
  const blobDir = path.join(storageRoot, "blobs");
  for (const directory of [projectRoot, canonDir, blobDir]) {
    mkdirSync(directory, { recursive: true });
  }
  return {
    storageRoot,
    canonDir,
    blobDir,
    projectRoot,
    scope: { projectId: "violette-project", taskId: "task-1", branchId: "main" },
    repair: null,
    leaseOverride: null,
    provider: {
      networkEnabled: false,
      config: {
        providerId: "violette-e2e-local",
        model: "deterministic-local",
        transport: "fake",
        maxOutputBytes: 65536,
      },
    },
    maxFrameBytes: 1024 * 1024,
    subscriptionQueue: 512,
  };
}

test("the normal composition bundle contains no deterministic E2E provider", () => {
  const text = readFileSync(normalBundle, "utf8");
  assert.equal(
    /violette-e2e-local|DeterministicLocalProvider|cancel-provider-turn|createE2eProviderFactory/.test(
      text,
    ),
    false,
  );
  const e2eText = readFileSync(e2eBundle, "utf8");
  assert.ok(e2eText.includes("violette-e2e-local"));
  assert.ok(e2eText.includes("DeterministicLocalProvider"));
  assert.ok(e2eText.includes("createE2eProviderFactory"));
});

test("the normal production composition refuses a fake provider configuration", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "violette-normal-provider-"));
  try {
    const mod = await import(pathToFileURL(normalBundle).href);
    assert.equal(typeof mod.createRuntimeComposition, "function");
    assert.throws(
      () => mod.createRuntimeComposition(config(root)),
      error =>
        error?.code === "PROVIDER_CONFIG_REQUIRED" ||
        /deterministic provider is not available/.test(String(error?.message ?? error)),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the explicitly designated E2E composition accepts the deterministic provider configuration", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "violette-e2e-provider-"));
  try {
    const mod = await import(pathToFileURL(e2eBundle).href);
    const composition = mod.createRuntimeComposition(config(root));
    assert.equal(typeof composition.open, "function");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
