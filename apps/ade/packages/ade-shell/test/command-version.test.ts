import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_2_1_0,
  LATEST_CONTRACT_VERSION,
  isSupportedContractVersion,
} from "../src/common/contracts";
import {
  negotiateRuntimeInitialize,
  type RuntimeInitializer,
} from "../src/node/runtime/client-sdk-adapter";
import {
  commandEnvelopeSchemaVersion,
  toolsForContractVersion,
} from "../src/node/runtime/host";

function initResult(contractVersion: string) {
  return {
    contractVersion,
    protocolVersion: "2.0",
    sessionId: "session",
    projectId: "project",
    taskId: "task",
    branchId: "branch",
    headSeq: 0,
    runState: "idle",
    methods: ["violette/command", "violette/subscribe", "violette/shutdown"],
  };
}

test("the app negotiates LATEST_CONTRACT_VERSION (2.1.0) first", async () => {
  const calls: Array<string | undefined> = [];
  const client: RuntimeInitializer = {
    async initialize(params) {
      calls.push(params?.contractVersion);
      return initResult(CONTRACT_VERSION_2_1_0) as never;
    },
  };
  const result = await negotiateRuntimeInitialize(client);
  assert.deepEqual(calls, ["2.1.0"]);
  assert.equal(result.contractVersion, "2.1.0");
  assert.equal(LATEST_CONTRACT_VERSION, "2.1.0");
});

test("a legacy 2.0.0-only sidecar falls back once to 2.0.0", async () => {
  const calls: Array<string | undefined> = [];
  const client: RuntimeInitializer = {
    async initialize(params) {
      calls.push(params?.contractVersion);
      if (params?.contractVersion === "2.1.0") {
        throw {
          code: "SCHEMA_VERSION_UNSUPPORTED",
          message: "unsupported contract version",
          retryable: false,
        };
      }
      return initResult(CONTRACT_VERSION) as never;
    },
  };
  const result = await negotiateRuntimeInitialize(client);
  assert.deepEqual(calls, ["2.1.0", "2.0.0"]);
  assert.equal(result.contractVersion, "2.0.0");
});

test("non-version negotiation errors are not retried as a downgrade", async () => {
  const calls: Array<string | undefined> = [];
  const client: RuntimeInitializer = {
    async initialize(params) {
      calls.push(params?.contractVersion);
      throw { code: "INTERNAL_ERROR", message: "boom", retryable: false };
    },
  };
  await assert.rejects(() => negotiateRuntimeInitialize(client));
  assert.deepEqual(calls, ["2.1.0"]);
});

test("every command envelope uses the negotiated run-scoped contract version", () => {
  assert.equal(commandEnvelopeSchemaVersion({ contractVersion: "2.1.0" }), "2.1.0");
  assert.equal(commandEnvelopeSchemaVersion({ contractVersion: "2.0.0" }), "2.0.0");
  assert.equal(commandEnvelopeSchemaVersion(null), "2.0.0");
  assert.equal(commandEnvelopeSchemaVersion({ contractVersion: "3.0.0" }), "2.0.0");
});

test("the 2.1.0 tool catalog adds command while 2.0.0 stays command-free", () => {
  assert.deepEqual(toolsForContractVersion("2.0.0"), ["read", "write", "edit"]);
  assert.deepEqual(toolsForContractVersion("2.1.0"), ["read", "write", "edit", "command"]);
  assert.deepEqual(toolsForContractVersion(null), ["read", "write", "edit"]);
  assert.equal(isSupportedContractVersion("2.0.0"), true);
  assert.equal(isSupportedContractVersion("2.1.0"), true);
  assert.equal(isSupportedContractVersion("3.0.0"), false);
});
