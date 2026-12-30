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
    /violette-e2e-local|DeterministicLocalProvider|cancel-provider-turn|command-tool|command-ok|createE2eProviderFactory/.test(
      text,
    ),
    false,
  );
  const e2eText = readFileSync(e2eBundle, "utf8");
  assert.ok(e2eText.includes("violette-e2e-local"));
  assert.ok(e2eText.includes("DeterministicLocalProvider"));
  assert.ok(e2eText.includes("createE2eProviderFactory"));
  assert.ok(e2eText.includes("command-tool"));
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

async function waitFor(predicate, timeoutMs = 15_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("the E2E deterministic provider emits a command tool call for the command marker prompt", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "violette-e2e-command-"));
  let runtime = null;
  try {
    const mod = await import(pathToFileURL(e2eBundle).href);
    const hostConfig = config(root);
    const composition = mod.createRuntimeComposition(hostConfig);
    runtime = await composition.open(hostConfig);
    await runtime.core.startTask({
      objective: "deterministic command",
      message: `please ${mod.E2E_COMMAND_MARKER} run`,
      contractVersion: "2.1.0",
    });
    const proposalEvent = await waitFor(async () => {
      const events = await runtime.core.events();
      return (
        events.find(
          (event) =>
            event.type === "tool.proposed" &&
            event.payload.toolName === "command" &&
            event.payload.origin === "provider",
        ) ?? null
      );
    }, 15_000, "provider command proposal");
    assert.equal(proposalEvent.schemaVersion, "2.1.0");
    assert.equal(proposalEvent.payload.providerToolCallId, "e2e-command-1");
    const toolCallId = proposalEvent.payload.toolCallId;
    // The durable tool.proposed row can appear before the approval state is
    // projected; wait for the state instead of asserting on the first tick.
    await waitFor(
      async () => runtime.core.toolState(toolCallId) === "awaiting_approval",
      15_000,
      "command proposal awaiting approval",
    );
    assert.equal(runtime.core.toolState(toolCallId), "awaiting_approval");

    await runtime.core.decide({
      toolCallId,
      proposalHash: proposalEvent.payload.proposalHash,
      decision: "approve",
      contractVersion: "2.1.0",
    });
    const executed = await runtime.core.execute({
      toolCallId,
      proposalHash: proposalEvent.payload.proposalHash,
      contractVersion: "2.1.0",
    });
    assert.equal(executed.status, "succeeded");
    assert.equal(executed.command?.exitCode, 0);
    assert.ok(executed.command?.stdout.blob?.ref);

    const events = await waitFor(async () => {
      const current = await runtime.core.events();
      return current.find((event) => event.type === "run.completed") !== undefined
        ? current
        : null;
    }, 15_000, "run completion after the deterministic command turn");
    const proposedBlobProposal = events.find(
      (event) => event.type === "tool.proposed" && event.payload.toolCallId === toolCallId,
    );
    assert.equal(proposedBlobProposal.schemaVersion, "2.1.0");
    assert.equal(proposedBlobProposal.payload.targetPath, ".");
    const requested = events.find(
      (event) =>
        event.type === "tool.approval_requested" &&
        event.payload.toolCallId === toolCallId,
    );
    assert.equal(requested?.payload.summary, "command (cwd: ., timeoutMs: 60000)");
    const finished = events.find(
      (event) => event.type === "tool.finished" && event.payload.toolCallId === toolCallId,
    );
    assert.equal(finished?.payload.verification, "process_exit_observed");
    assert.equal(finished?.payload.command?.exitCode, 0);
    const projected = events.find(
      (event) =>
        event.type === "tool.result_projected" && event.payload.toolCallId === toolCallId,
    );
    assert.ok(projected !== undefined, "command projection event recorded");
    assert.equal(projected.schemaVersion, "2.1.0");
    assert.equal(projected.payload.toolName, "command");
    assert.equal(projected.payload.status, "succeeded");
    assert.equal(projected.payload.projectionBytes <= 4096, true);
    assert.equal(JSON.stringify(events).includes(mod.E2E_COMMAND_TEXT), false);
    for (const event of events) {
      if (event.runId !== null && event.runId !== undefined) {
        assert.equal(event.schemaVersion, "2.1.0", event.type);
      }
    }
  } finally {
    await runtime?.dispose().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
