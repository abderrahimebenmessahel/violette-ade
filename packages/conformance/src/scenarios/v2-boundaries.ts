import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  EMPTY_CONTENT_HASH,
  PROVIDER_TOOL_RESULT_MAX_BYTES,
  buildCommandEnvelope,
  computeSnapshotDigest,
  newUuid,
  sha256Hex,
} from "@violette/contracts";
import {
  eventsOfType,
  expectVioletteError,
  externalWrite,
  newFakeProvider,
  proposeRead,
  proposeWrite,
  scenario,
  startRun,
} from "../kit/helpers.ts";
import { ReferenceSystem } from "../reference/system.ts";
import { StdioRpcClient } from "../reference/rpc-client.ts";
import { ReferenceCompiler as LocalCompiler } from "../reference/compiler.ts";

export const readByteRangesScenario = scenario(
  "read-byte-ranges",
  "Reads are byte-ranged with UTF-8 boundary handling and an explicit truncation summary",
  ["TOOL-9", "READ-1", "READ-2", "READ-3", "F9"],
  async (ctx) => {
    const system = await ctx.newSystem();
    const content = Buffer.from("Aé€\r\nZ", "utf8"); // 41 c3 a9 e2 82 ac 0d 0a 5a
    await writeFile(join(ctx.dir, "bytes.txt"), content);
    try {
      await startRun(system);

      const full = await proposeRead(system, "bytes.txt");
      assert.equal(full.state, "approved", "reads are policy-approved");
      await system.execute({ toolCallId: full.toolCallId, proposalHash: full.proposalHash });
      const fullFinished = eventsOfType(await system.events(), "tool.finished").at(-1);
      assert.ok(fullFinished !== undefined && fullFinished.type === "tool.finished");
      assert.ok(fullFinished.payload.read !== null);
      assert.equal(fullFinished.payload.read?.totalBytes, content.length);
      assert.equal(fullFinished.payload.read?.truncated, false);
      assert.equal(fullFinished.payload.read?.nextOffset, null);

      const ranged = await system.propose({
        toolName: "read",
        args: { path: "bytes.txt", offset: 1, limit: 2 },
      });
      await system.execute({ toolCallId: ranged.toolCallId, proposalHash: ranged.proposalHash });
      let finished = eventsOfType(await system.events(), "tool.finished").at(-1);
      assert.ok(finished !== undefined && finished.type === "tool.finished");
      assert.deepEqual(finished.payload.read, {
        offset: 1,
        totalBytes: content.length,
        returnedBytes: 2,
        truncated: true,
        nextOffset: 3,
      });
      assert.ok(finished.payload.result !== null);
      const blob = await readFile(join(system.root, ".violette", "blobs", finished.payload.result.ref));
      assert.deepEqual(blob, Buffer.from("é", "utf8"), "the multibyte character is whole");

      // An offset inside a multibyte sequence advances to the next boundary.
      const inside = await system.propose({
        toolName: "read",
        args: { path: "bytes.txt", offset: 2, limit: 5 },
      });
      await system.execute({ toolCallId: inside.toolCallId, proposalHash: inside.proposalHash });
      finished = eventsOfType(await system.events(), "tool.finished").at(-1);
      assert.ok(finished !== undefined && finished.type === "tool.finished");
      assert.equal(finished.payload.read?.offset, 3);
      assert.ok(finished.payload.result !== null);
      const second = await readFile(join(system.root, ".violette", "blobs", finished.payload.result.ref));
      assert.deepEqual(second, Buffer.from("€\r\n", "utf8"), "CRLF is preserved byte-for-byte");

      // A limit above the hard maximum is clamped, not rejected.
      const clamped = await system.propose({
        toolName: "read",
        args: { path: "bytes.txt", limit: 300_000 },
      });
      await system.execute({ toolCallId: clamped.toolCallId, proposalHash: clamped.proposalHash });
      finished = eventsOfType(await system.events(), "tool.finished").at(-1);
      assert.ok(finished !== undefined && finished.type === "tool.finished");
      assert.equal(finished.payload.read?.truncated, false);
      assert.equal(finished.payload.read?.returnedBytes, content.length);
    } finally {
      await system.dispose();
    }
  },
);

export const internalLinksScenario = scenario(
  "links-resolving-inside-allowed-and-hardlinks-rejected",
  "Links that resolve inside the project are allowed; escapes and hard-linked targets are rejected",
  ["TEX-7", "SEC-5", "SEC-9", "F11", "F16"],
  async (ctx) => {
    const project = join(ctx.dir, "project");
    const outside = join(ctx.dir, "outside");
    await mkdir(join(project, "sub"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(project, "sub", "file.txt"), "inside\n");
    await writeFile(join(outside, "secret.txt"), "outside\n");
    await symlink(
      join(project, "sub"),
      join(project, "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const insideHash = sha256Hex(Buffer.from("inside\n", "utf8"));

    const system = await ctx.target.create({ dir: project });
    try {
      await startRun(system);
      // A link that resolves inside the project is allowed.
      const through = await proposeWrite(system, "link/file.txt", "through link\n", insideHash);
      await system.decide({
        toolCallId: through.toolCallId,
        proposalHash: through.proposalHash,
        decision: "approve",
      });
      const result = await system.execute({
        toolCallId: through.toolCallId,
        proposalHash: through.proposalHash,
      });
      assert.equal(result.status, "succeeded");
      assert.equal(await readFile(join(project, "sub", "file.txt"), "utf8"), "through link\n");

      // A link that resolves outside is rejected before any mutation.
      await symlink(
        outside,
        join(project, "escape"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const outsideHash = sha256Hex(Buffer.from("outside\n", "utf8"));
      const escape = await proposeWrite(system, "escape/secret.txt", "hacked\n", outsideHash);
      await system.decide({
        toolCallId: escape.toolCallId,
        proposalHash: escape.proposalHash,
        decision: "approve",
      });
      const escaped = await system.execute({
        toolCallId: escape.toolCallId,
        proposalHash: escape.proposalHash,
      });
      assert.equal(escaped.status, "failed");
      assert.equal(escaped.error?.code, "PATH_ESCAPE");
      assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "outside\n");

      // A hard-linked target is rejected where nlink is available.
      const outsideFile = join(outside, "shared.txt");
      await writeFile(outsideFile, "outside original\n");
      try {
        const { link } = await import("node:fs/promises");
        await link(outsideFile, join(project, "innocent.txt"));
        const read = await proposeRead(system, "innocent.txt");
        const readResult = await system.execute({
          toolCallId: read.toolCallId,
          proposalHash: read.proposalHash,
        });
        assert.equal(readResult.status, "failed");
        assert.equal(readResult.error?.code, "PATH_HARD_LINK");
      } catch (error) {
        if ((error as { code?: string }).code !== "EPERM") throw error;
        // Some CI filesystems forbid hard links; that is a capability gap.
      }
    } finally {
      await system.dispose();
    }
  },
  { symlinks: true },
);

export const agentLoopScenario = scenario(
  "agent-loop-read-write-and-limit",
  "The model-driven loop receives tool definitions, proposes tools, executes policy/user approvals, and feeds back a bounded projection",
  ["PROV-6", "PROV-7", "CAN-5", "TOOL-9", "AGENT-1", "AGENT-2", "AGENT-3", "AGENT-4", "F7", "F10"],
  async (ctx) => {
    const system = await ctx.newSystem();
    await externalWrite(system, "readme.txt", "hello\n");
    try {
      await startRun(system);
      const provider = newFakeProvider([
        {
          toolCall: {
            providerToolCallId: "p-read-1",
            toolName: "read",
            arguments: { path: "readme.txt" },
          },
        },
        { text: "done reading" },
      ]);
      const result = await system.runAgentLoop(provider);
      assert.equal(result.status, "completed");
      if (result.status !== "completed") throw new Error("expected completion");
      assert.equal(result.message, "done reading");
      assert.equal(result.iterations, 2);
      assert.equal(provider.calls.length, 2);
      assert.equal(provider.calls[0]?.tools.length, 3, "the provider receives tool definitions");

      const events = await system.events();
      const proposed = eventsOfType(events, "tool.proposed")[0];
      assert.ok(proposed !== undefined);
      assert.equal(proposed.payload.origin, "provider");
      assert.equal(proposed.payload.providerToolCallId, "p-read-1");
      assert.notEqual(proposed.payload.toolCallId, "p-read-1");
      const approved = eventsOfType(events, "tool.approved")[0];
      assert.equal(approved?.payload.approvedBy, "policy");
      assert.equal(eventsOfType(events, "tool.result_projected").length, 1);
      const projection = eventsOfType(events, "tool.result_projected")[0];
      assert.ok(projection !== undefined);
      assert.equal(projection.payload.toolName, "read");
      assert.equal(projection.payload.truncated, false);

      const toolMessage = provider.calls[1]?.messages.at(-1);
      assert.equal(toolMessage?.role, "tool");
      assert.equal(toolMessage?.content, "hello\n", "the bounded result reaches the model");
      assert.equal(toolMessage?.providerToolCallId, "p-read-1");
    } finally {
      await system.dispose();
    }
  },
  { agentLoop: true },
);

export const agentWriteApprovalScenario = scenario(
  "agent-loop-write-requires-user-approval",
  "A mutating tool is executed only after the host oracle approves it; otherwise the loop stops awaiting approval",
  ["TOOL-9", "AGENT-2", "AGENT-3", "F6"],
  async (ctx) => {
    const system = await ctx.newSystem();
    const baseHash = await externalWrite(system, "write.txt", "base\n");
    try {
      await startRun(system);
      const provider = newFakeProvider([
        {
          toolCall: {
            providerToolCallId: "p-write-1",
            toolName: "write",
            arguments: { path: "write.txt", content: "approved\n", baseContentHash: baseHash },
          },
        },
        { text: "done writing" },
      ]);
      const result = await system.runAgentLoop(provider, { approve: () => true });
      assert.equal(result.status, "completed");
      assert.equal(await readFile(join(ctx.dir, "write.txt"), "utf8"), "approved\n");
      const approved = eventsOfType(await system.events(), "tool.approved").at(-1);
      assert.equal(approved?.payload.approvedBy, "user");
    } finally {
      await system.dispose();
    }

    // Without the oracle the loop stops at awaiting_approval and executes
    // nothing; the host can still decide and execute explicitly.
    const secondDir = join(ctx.dir, "agent-write-2");
    await mkdir(secondDir, { recursive: true });
    const second = await ctx.target.create({ dir: secondDir });
    const secondHash = await externalWrite(second, "second.txt", "base\n");
    try {
      await startRun(second);
      const provider = newFakeProvider({
        toolCall: {
          providerToolCallId: "p-write-2",
          toolName: "write",
          arguments: { path: "second.txt", content: "guarded\n", baseContentHash: secondHash },
        },
      });
      const result = await second.runAgentLoop(provider, { maxToolIterations: 1 });
      assert.equal(result.status, "awaiting_approval");
      if (result.status !== "awaiting_approval") throw new Error("expected approval gate");
      assert.equal(
        eventsOfType(await second.events(), "tool.finished").length,
        0,
        "no tool executed without approval",
      );
      await second.decide({
        toolCallId: result.toolCallId,
        proposalHash: result.proposalHash,
        decision: "approve",
      });
      await second.execute({
        toolCallId: result.toolCallId,
        proposalHash: result.proposalHash,
      });
      assert.equal(await readFile(join(secondDir, "second.txt"), "utf8"), "guarded\n");
    } finally {
      await second.dispose();
    }
  },
  { agentLoop: true },
);

export const agentProjectionScenario = scenario(
  "agent-loop-projection-is-bounded-and-redacted",
  "The provider receives at most 4 KiB with secret-like material redacted, and Canon records only metadata",
  ["AGENT-5", "SEC-8", "PROV-7"],
  async (ctx) => {
    const syntheticKey = ["sk", "live", "abcdefghijklmnopqrstuvwx"].join("-");
    const content = `token=${syntheticKey}\n${"A".repeat(8_000)}\n`;
    const system = await ctx.newSystem();
    await externalWrite(system, "secret.txt", content);
    try {
      await startRun(system);
      const provider = newFakeProvider([
        {
          toolCall: {
            providerToolCallId: "p-secret-1",
            toolName: "read",
            arguments: { path: "secret.txt" },
          },
        },
        { text: "done" },
      ]);
      const result = await system.runAgentLoop(provider);
      assert.equal(result.status, "completed");

      const projection = eventsOfType(await system.events(), "tool.result_projected")[0];
      assert.ok(projection !== undefined);
      assert.equal(projection.payload.truncated, true);
      assert.equal(projection.payload.redactions.includes("openai"), true);
      assert.ok(projection.payload.projectionBytes <= PROVIDER_TOOL_RESULT_MAX_BYTES);
      assert.ok(projection.payload.originalBytes > PROVIDER_TOOL_RESULT_MAX_BYTES);
      assert.equal(
        projection.payload.summary.includes(syntheticKey),
        false,
        "durable metadata never carries the content",
      );

      const toolMessage = provider.calls[1]?.messages.at(-1);
      assert.equal(toolMessage?.role, "tool");
      assert.equal(toolMessage?.content.includes(syntheticKey), false);
      assert.equal(toolMessage?.content.includes("[REDACTED:openai]"), true);
      assert.ok(
        Buffer.byteLength(toolMessage?.content ?? "", "utf8") <=
          PROVIDER_TOOL_RESULT_MAX_BYTES,
      );
    } finally {
      await system.dispose();
    }
  },
  { agentLoop: true },
);

export const iterationLimitScenario = scenario(
  "agent-loop-iteration-limit",
  "The agent loop terminates at the iteration limit without failing the run",
  ["AGENT-4", "RUN-10"],
  async (ctx) => {
    const system = await ctx.newSystem();
    await externalWrite(system, "loop.txt", "loop\n");
    try {
      await startRun(system);
      const provider = newFakeProvider({
        toolCall: {
          providerToolCallId: "p-loop",
          toolName: "read",
          arguments: { path: "loop.txt" },
        },
      });
      const result = await system.runAgentLoop(provider, { maxToolIterations: 2 });
      assert.equal(result.status, "iteration_limit");
      if (result.status !== "iteration_limit") throw new Error("expected a limit");
      assert.equal(result.maxToolIterations, 2);
      assert.equal(provider.calls.length, 2);
      assert.equal(system.runState(), "running", "the limit is not a run failure");
    } finally {
      await system.dispose();
    }
  },
  { agentLoop: true },
);

export const abortedTurnCannotExecuteScenario = scenario(
  "aborted-turn-never-executes-a-tool-call",
  "A cancelled provider turn cannot produce a proposal or execute a tool",
  ["CAN-5", "AGENT-5"],
  async (ctx) => {
    const system = await ctx.newSystem();
    await externalWrite(system, "cancel.txt", "cancel\n");
    try {
      await startRun(system);
      const provider = newFakeProvider(
        {
          text: "xx",
          gateAfterFrame: 1,
          toolCall: {
            providerToolCallId: "p-cancel",
            toolName: "write",
            arguments: { path: "cancel.txt", content: "no\n", baseContentHash: EMPTY_CONTENT_HASH },
          },
        },
      );
      const turnPromise = system.startTurn(provider);
      await provider.waitForFrame(1);
      await system.cancel({ reason: "stop before the tool call" });
      provider.releaseGate();
      const turn = await turnPromise;
      assert.equal(turn.aborted, true);
      assert.equal(turn.toolCall, null, "the aborted turn exposes no tool call");
      const events = await system.events();
      assert.equal(eventsOfType(events, "tool.proposed").length, 0);
      assert.equal(eventsOfType(events, "tool.finished").length, 0);
    } finally {
      await system.dispose();
    }
  },
);

export const compileAttestationAndBudgetScenario = scenario(
  "compile-attestation-budget-and-purity",
  "Compile trusts only an attested snapshot, trims the selected header, ignores token caps, and never initializes storage",
  ["CMP-1", "CMP-2", "CMP-3", "CMP-7a", "CMP-12", "CMP-13", "F6", "F8", "F19"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      for (let index = 0; index < 6; index += 1) {
        await system.appendSessionSummary({ summary: `summary-${index}-${"s".repeat(60)}` });
      }
      const snapshot = await system.attestCanonSnapshot();
      const summaries = eventsOfType(await system.events(), "session.summary_appended");
      const selected = summaries.map((event) => event.seq);
      const compiler = new LocalCompiler();
      const base = {
        compileId: newUuid(),
        projectId: "violette-project",
        taskId: "task-1",
        runId: snapshot.rows.find((row) => row.type === "run.started")?.runId ?? "run",
        canon: snapshot,
        userMessage: "next",
        selection: {
          mode: "provided" as const,
          rowIndices: selected,
          sessionSummary: null,
          selectionHash: null,
        },
        unresolvedSideEffects: [],
      };
      const full = compiler.compile({
        ...base,
        budget: { maxPromptBytes: 1_000_000, maxEstimatedTokens: null },
      });
      const budget = full.promptBytes - 1;
      const trimmed = compiler.compile({
        ...base,
        budget: { maxPromptBytes: budget, maxEstimatedTokens: null },
      });
      assert.ok(trimmed.promptBytes <= budget, "the selected header is charged to the budget");
      assert.equal(trimmed.provenance.omittedRows.at(-1)?.reason, "budget");

      // Tokens are advisory.
      assert.doesNotThrow(() =>
        compiler.compile({ ...base, budget: { maxPromptBytes: 1_000_000, maxEstimatedTokens: 1 } }),
      );

      // A snapshot whose rows no longer match its digest is rejected.
      const tampered = {
        ...snapshot,
        rows: snapshot.rows.slice(0, -1),
        rowCount: snapshot.rows.length - 1,
      };
      assert.throws(
        () =>
          compiler.compile({
            ...base,
            canon: tampered,
            budget: { maxPromptBytes: 65536, maxEstimatedTokens: null },
          }),
        (error: unknown) => (error as { code?: string }).code === "COMPILE_UNVERIFIED_CANON",
      );
      // The digest function is the same one the compiler checks.
      assert.equal(computeSnapshotDigest(snapshot.rows), snapshot.snapshotDigest);
    } finally {
      await system.dispose();
    }

    // Compile on a fresh runtime does not initialize or append.
    const fresh = new ReferenceSystem({
      dir: join(ctx.dir, "fresh-compile"),
      projectId: "violette-project",
      taskId: "task-1",
    });
    try {
      const before = (await fresh.events()).length;
      await expectVioletteError(
        fresh.compile({
          compileId: newUuid(),
          userMessage: "x",
          budget: { maxPromptBytes: 1024, maxEstimatedTokens: null },
          selection: { mode: "provided", rowIndices: [], sessionSummary: null, selectionHash: null },
        }),
        "RUN_NOT_FOUND",
      );
      assert.equal((await fresh.events()).length, before, "Compile appended nothing");
    } finally {
      await fresh.dispose();
    }
  },
);

export const stdioRpcScenario = scenario(
  "jsonrpc-stdio-process-boundary",
  "A real child process validates command envelopes, replays and streams events, deduplicates delivery, and restarts",
  ["RPC-1", "RPC-3", "RPC-4", "RPC-5", "RPC-6", "TRANS-2", "TRANS-6", "F7"],
  async (ctx) => {
    const project = join(ctx.dir, "rpc-project");
    await mkdir(project, { recursive: true });
    const client = StdioRpcClient.spawn({ dir: project });
    let firstRunId: string;
    let proposeCommandId: string;
    let proposal: { toolCallId: string; proposalHash: string };
    let headAfterProposal: number;
    try {
      const init = await client.initialize();
      assert.equal(init.contractVersion, "2.0.0");
      assert.equal(init.runState, "idle");

      const startEnvelope = buildCommandEnvelope({
        type: "command.task.start",
        payload: { objective: "rpc run", message: "make a change" },
        commandId: newUuid(),
        projectId: init.projectId,
        taskId: init.taskId,
        runId: null,
        timestamp: new Date().toISOString(),
      });
      const started = await client.request<{ runId: string; seq: number }>("violette/command", {
        envelope: startEnvelope as never,
      });
      firstRunId = started.runId;
      assert.equal(typeof firstRunId, "string");

      // Subscription: replay then live delivery.
      const subscription = await client.subscribe(-1);
      const replayed = await subscription.next();
      assert.equal(replayed.type, "runtime.started");

      proposeCommandId = newUuid();
      const proposeEnvelope = buildCommandEnvelope({
        type: "command.tool.propose",
        payload: { toolName: "read", arguments: { path: "missing.txt" } },
        commandId: proposeCommandId,
        projectId: init.projectId,
        taskId: init.taskId,
        runId: firstRunId,
        timestamp: new Date().toISOString(),
      });
      const proposed = await client.request<{
        toolCallId: string;
        proposalHash: string;
        state: string;
      }>("violette/command", { envelope: proposeEnvelope as never });
      proposal = { toolCallId: proposed.toolCallId, proposalHash: proposed.proposalHash };
      assert.equal(proposed.state, "approved", "read is policy-approved at the boundary");

      const executeResult = await client.request<{ status: string; error: { code: string } | null }>(
        "violette/command",
        {
          envelope: buildCommandEnvelope({
            type: "command.tool.execute",
            payload: { toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash },
            commandId: newUuid(),
            projectId: init.projectId,
            taskId: init.taskId,
            runId: firstRunId,
            timestamp: new Date().toISOString(),
          }) as never,
        },
      );
      assert.equal(executeResult.status, "failed");
      assert.equal(executeResult.error?.code, "TARGET_NOT_FILE");

      // Collect until the live tool.finished event reaches the subscriber.
      let sawFinished = false;
      for (let index = 0; index < 40 && !sawFinished; index += 1) {
        const event = await subscription.next();
        if (event.type === "tool.failed") sawFinished = true;
      }
      assert.equal(sawFinished, true, "live events are delivered over the pipe");

      // Duplicate delivery on a second logical connection is absorbed.
      const secondSession = await client.initialize();
      assert.notEqual(secondSession.sessionId, init.sessionId);
      const duplicate = await client.request<{ runId: string; replayed: boolean }>(
        "violette/command",
        { envelope: startEnvelope as never },
      );
      assert.equal(duplicate.runId, firstRunId);
      assert.equal(duplicate.replayed, true);

      // A malformed envelope is rejected at receipt with the typed code.
      const invalid = { ...startEnvelope, schemaVersion: "1.0.0" };
      const error = await client
        .request("violette/command", { envelope: invalid as never })
        .then(() => null)
        .catch((reason: unknown) => reason as { code?: string });
      assert.equal(error?.code, "SCHEMA_VERSION_UNSUPPORTED");
      const head = await client.initialize();
      headAfterProposal = head.headSeq;
      assert.equal(head.runState, "running");
    } finally {
      await client.close();
    }

    // Clean restart: seq continues and a duplicate command is still absorbed.
    const restarted = StdioRpcClient.spawn({ dir: project });
    try {
      const init = await restarted.initialize();
      assert.ok(init.headSeq >= headAfterProposal, "no seq reuse after restart");
      const replay = await restarted.request<{ toolCallId: string; replayed: boolean }>(
        "violette/command",
        {
          envelope: buildCommandEnvelope({
            type: "command.tool.propose",
            payload: { toolName: "read", arguments: { path: "missing.txt" } },
            commandId: proposeCommandId,
            projectId: init.projectId,
            taskId: init.taskId,
            runId: firstRunId,
            timestamp: new Date().toISOString(),
          }) as never,
        },
      );
      assert.equal(replay.replayed, true);
      assert.equal(replay.toolCallId, proposal.toolCallId);
    } finally {
      await restarted.close();
    }
  },
);

export const oneOutstandingToolScenario = scenario(
  "one-outstanding-tool-per-run",
  "A second proposal is refused while one tool is awaiting approval, approved, or executing",
  ["RUN-10", "F10"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      await startRun(system);
      await proposeWrite(system, "a.txt", "a\n", EMPTY_CONTENT_HASH);
      await expectVioletteError(
        system.propose({ toolName: "read", args: { path: "a.txt" } }),
        "TOOL_IN_PROGRESS",
      );
    } finally {
      await system.dispose();
    }
  },
);
