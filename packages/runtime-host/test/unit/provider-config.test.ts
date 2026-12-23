import { describe, it } from "node:test";
import assert from "node:assert/strict";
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

function providerConfig(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    providerId: "openai-compatible",
    model: "mock-model",
    transport: "http",
    baseUrl: "https://api.example.com/v1",
    credential: { kind: "secret-ref", handle: "provider-0123456789abcdef0123456789abcdef" },
    maxOutputBytes: 65536,
    networkEnabled: true,
    ...overrides,
  });
}

describe("provider endpoint policy configuration", () => {
  it("accepts explicit loopback, private-network, and timeout options", () => {
    const { config } = parseSidecarArgs(
      base([
        "--provider",
        providerConfig({
          baseUrl: "http://127.0.0.1:11434/v1",
          allowLoopbackHttp: true,
          allowPrivateNetwork: true,
          timeoutMs: 12345,
        }),
      ]),
    );
    assert.equal(config.provider?.networkEnabled, true);
    assert.equal(config.provider?.allowLoopbackHttp, true);
    assert.equal(config.provider?.allowPrivateNetwork, true);
    assert.equal(config.provider?.timeoutMs, 12345);
    assert.equal(config.provider?.config.credential?.kind, "secret-ref");
  });

  it("rejects malformed policy flags, unknown key-like fields, and out-of-range timeouts", () => {
    for (const overrides of [
      { allowLoopbackHttp: "yes" },
      { allowPrivateNetwork: 1 },
      { timeoutMs: 0 },
      { timeoutMs: 600001 },
      { timeoutMs: 1.5 },
      { apiKey: "not-allowed" },
    ]) {
      assert.throws(
        () => parseSidecarArgs(base(["--provider", providerConfig(overrides)])),
        (error: unknown) => (error as { code?: string }).code === "INVALID_PARAMS",
        JSON.stringify(overrides),
      );
    }
  });
});
