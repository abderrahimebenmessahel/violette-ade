import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { parseSidecarArgs } from "../../src/config/host-config.ts";

const ROOT = process.platform === "win32" ? "C:\\violette-data" : "/var/lib/violette";

function base(extra: string[] = []): string[] {
  return [
    "--storage-root",
    ROOT,
    "--project",
    "project-1",
    "--task",
    "task-1",
    "--composition",
    "C:\\app\\composition.mjs",
    ...extra,
  ];
}

describe("sidecar startup configuration", () => {
  it("injects roots and defaults without reading the environment", () => {
    const { config, composition } = parseSidecarArgs(base());
    assert.equal(config.storageRoot, ROOT);
    assert.ok(isAbsolute(config.canonDir));
    assert.ok(isAbsolute(config.blobDir));
    assert.equal(config.projectRoot, ROOT);
    assert.deepEqual(config.scope, {
      projectId: "project-1",
      taskId: "task-1",
      branchId: "main",
    });
    assert.equal(config.repair, null);
    assert.equal(config.leaseOverride, null);
    assert.equal(config.provider, null);
    assert.equal(config.maxFrameBytes, 1024 * 1024);
    assert.equal(config.subscriptionQueue, 512);
    assert.equal(composition, "C:\\app\\composition.mjs");
  });

  it("treats an explicit decision flag as the human confirmation", () => {
    const { config } = parseSidecarArgs(
      base(["--repair-decision", "dec-1", "--unlock-decision", "dec-2"]),
    );
    assert.deepEqual(config.repair, { decisionId: "dec-1", confirmed: true });
    assert.deepEqual(config.leaseOverride, { decisionId: "dec-2", confirmed: true });
  });

  it("requires absolute injected roots", () => {
    assert.throws(
      () =>
        parseSidecarArgs([
          "--storage-root",
          "relative/path",
          "--project",
          "p",
          "--task",
          "t",
          "--composition",
          "x",
        ]),
      (error: unknown) => (error as { code?: string }).code === "INVALID_PARAMS",
    );
  });

  it("rejects unknown, duplicate, and dangling flags", () => {
    assert.throws(() => parseSidecarArgs(base(["--nope", "x"])));
    assert.throws(() => parseSidecarArgs(base(["--project", "again"])));
    assert.throws(() => parseSidecarArgs([...base(), "--branch"]));
  });

  it("rejects invalid slugs and frames the caps", () => {
    assert.throws(() =>
      parseSidecarArgs([
        "--storage-root",
        ROOT,
        "--project",
        "bad project",
        "--task",
        "t",
        "--composition",
        "x",
      ]),
    );
    assert.throws(() => parseSidecarArgs(base(["--subscription-queue", "0"])));
    assert.throws(() => parseSidecarArgs(base(["--max-frame-bytes", "10"])));
  });

  it("accepts an explicit fake provider without a credential", () => {
    const { config } = parseSidecarArgs(
      base([
        "--provider",
        JSON.stringify({
          providerId: "fake",
          model: "fake-model",
          transport: "fake",
          maxOutputBytes: 4096,
        }),
      ]),
    );
    assert.equal(config.provider?.config.transport, "fake");
    assert.equal(config.provider?.networkEnabled, false);
  });

  it("fails closed for an http provider unless egress, baseUrl, and a SecretRef are all explicit", () => {
    const withoutEgress = JSON.stringify({
      providerId: "openai",
      model: "m",
      transport: "http",
      baseUrl: "https://example.invalid/v1",
      credential: { kind: "secret-ref", handle: "provider-key" },
    });
    assert.throws(
      () => parseSidecarArgs(base(["--provider", withoutEgress])),
      (error: unknown) => (error as { code?: string }).code === "PROVIDER_CONFIG_REQUIRED",
    );

    const complete = JSON.stringify({
      providerId: "openai",
      model: "m",
      transport: "http",
      baseUrl: "https://example.invalid/v1",
      credential: { kind: "secret-ref", handle: "provider-key" },
      networkEnabled: true,
    });
    const { config } = parseSidecarArgs(base(["--provider", complete]));
    assert.equal(config.provider?.networkEnabled, true);
    assert.equal(config.provider?.config.credential?.handle, "provider-key");
  });

  it("rejects a raw secret smuggled in as an unknown provider field", () => {
    const smuggled = JSON.stringify({
      providerId: "openai",
      model: "m",
      transport: "http",
      baseUrl: "https://example.invalid/v1",
      credential: { kind: "secret-ref", handle: "provider-key" },
      networkEnabled: true,
      apiKey: "sk-live-secret-value",
    });
    assert.throws(
      () => parseSidecarArgs(base(["--provider", smuggled])),
      (error: unknown) => (error as { code?: string }).code === "INVALID_PARAMS",
    );
  });

  it("rejects a credential object that tries to carry a value", () => {
    const smuggled = JSON.stringify({
      providerId: "openai",
      model: "m",
      transport: "fake",
      credential: { kind: "secret-ref", handle: "provider-key", value: "sk-live" },
    });
    assert.throws(
      () => parseSidecarArgs(base(["--provider", smuggled])),
      (error: unknown) => (error as { code?: string }).code === "INVALID_PARAMS",
    );
  });
});
