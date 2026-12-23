// Plain-JavaScript smoke test for the compiled production artifact.
//
// It deliberately imports ONLY `dist/index.js` (no TypeScript source and no
// @violette/* source packages), proving the bundled runtime runs without Node
// type stripping on the production toolchain.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createRuntimeCore } from "../dist/index.js";

class MemoryCanon {
  constructor() {
    this.rows = [];
  }

  async append(draft) {
    const envelope = {
      ...draft,
      seq: this.rows.length,
      canonRef: { branchId: "main", rowIndex: this.rows.length },
    };
    this.rows.push(envelope);
    return envelope;
  }

  async readAll() {
    return [...this.rows];
  }

  async readAfter(seq) {
    return this.rows.filter((row) => row.seq > seq);
  }

  async headSeq() {
    return this.rows.length - 1;
  }

  async verify() {
    return { ok: true, rows: this.rows.length, lastRowHash: "mem", lastSeq: this.rows.length - 1, fileBytes: 0 };
  }

  async close() {}
}

function transport(canon) {
  return {
    append: (draft) => canon.append(draft),
    subscribe: async function* () {},
    headSeq: () => canon.headSeq(),
    close: async () => {},
  };
}

function gateway(canon, scope) {
  const emit = async (type, payload, commandId, runId) =>
    canon.append({
      schemaVersion: "2.0.0",
      eventId: randomUUID(),
      commandId,
      seq: null,
      projectId: scope.projectId,
      taskId: scope.taskId,
      runId,
      causationId: null,
      correlationId: null,
      timestamp: new Date().toISOString(),
      type,
      canonRef: null,
      payload,
    });

  return {
    async propose(input) {
      const toolCallId = randomUUID();
      const proposalHash = "a".repeat(64);
      await emit(
        "tool.proposed",
        {
          toolCallId,
          providerToolCallId: input.providerToolCallId ?? null,
          origin: input.origin ?? "host",
          toolName: input.toolName,
          proposalHash,
          proposalRef: "b".repeat(64),
          targetPath: input.args.path,
          baseContentHash: input.args.baseContentHash ?? null,
          argumentsBytes: 1,
        },
        input.commandId,
        input.runId,
      );
      await emit(
        "tool.approved",
        {
          toolCallId,
          proposalHash,
          approvalId: randomUUID(),
          approvedBy: input.toolName === "read" ? "policy" : "user",
        },
        input.commandId,
        input.runId,
      );
      return {
        toolCallId,
        proposalHash,
        proposalRef: "b".repeat(64),
        toolName: input.toolName,
        targetPath: input.args.path,
        state: "approved",
        seq: canon.rows.length - 1,
        replayed: false,
      };
    },
    async decide(input) {
      await emit(
        "tool.approved",
        {
          toolCallId: input.toolCallId,
          proposalHash: input.proposalHash,
          approvalId: randomUUID(),
          approvedBy: "user",
        },
        input.commandId,
        input.runId,
      );
      return {
        toolCallId: input.toolCallId,
        proposalHash: input.proposalHash,
        state: "approved",
        seq: canon.rows.length - 1,
        replayed: false,
      };
    },
    async execute(input) {
      await emit(
        "tool.started",
        {
          toolCallId: input.toolCallId,
          commandId: input.commandId,
          toolName: "read",
          proposalHash: input.proposalHash,
          targetPath: "x.txt",
          baseContentHash: null,
          plannedPostContentHash: null,
          preImageRef: null,
          tempFileName: null,
          raceDoctrine:
            "revalidation_detects_pre_commit_drift_only; hash_equality_is_not_atomic_cas",
        },
        input.commandId,
        input.runId,
      );
      await emit(
        "tool.finished",
        {
          toolCallId: input.toolCallId,
          commandId: input.commandId,
          toolName: "read",
          proposalHash: input.proposalHash,
          targetPath: "x.txt",
          postContentHash: null,
          result: null,
          read: {
            offset: 0,
            totalBytes: 0,
            returnedBytes: 0,
            truncated: false,
            nextOffset: null,
          },
          patch: null,
          directorySync: "not_applicable",
          verification: "read_completed",
        },
        input.commandId,
        input.runId,
      );
      return {
        toolCallId: input.toolCallId,
        commandId: input.commandId,
        toolName: "read",
        targetPath: "x.txt",
        status: "succeeded",
        postContentHash: null,
        error: null,
        seq: canon.rows.length - 1,
        replayed: false,
      };
    },
    async reconcile() {
      throw new Error("not used");
    },
  };
}

test("compiled dist runs without any TypeScript source resolution", async () => {
  const canon = new MemoryCanon();
  const scope = { projectId: "p", taskId: "t", branchId: "main" };
  const core = createRuntimeCore({
    scope,
    canon,
    transport: transport(canon),
    blobs: { read: async () => null },
    compile: { compile: () => ({ prompt: "" }) },
    tools: gateway(canon, scope),
    controls: { leaseBreak: null, repair: null, lease: null },
    provider: null,
    secrets: null,
    now: () => new Date().toISOString(),
    newId: () => randomUUID(),
    platform: "win32",
    nodeVersion: process.version,
    pid: process.pid,
  });
  const startup = await core.init();
  assert.equal(startup.runState, "idle");
  assert.equal(canon.rows[0].type, "runtime.started");

  const started = await core.startTask({ objective: "smoke", message: "run" });
  assert.equal(core.runState(), "running");
  assert.equal(typeof started.runId, "string");

  const proposal = await core.propose({ toolName: "read", args: { path: "x.txt" } });
  assert.equal(proposal.state, "approved");
  const executed = await core.execute({
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
  });
  assert.equal(executed.status, "succeeded");
  await core.completeRun();
  assert.equal(core.runState(), "completed");
  await core.dispose();
  await canon.close();
});
