/**
 * C5 real-composition integration cases for the 2.1.0 `command` tool
 * (INT-CMD-01..INT-CMD-18).
 *
 * Every case drives the real A1-A4 composition (buildRuntimeComposition over
 * an external project/canon/blob layout). Deterministic behaviour comes only
 * from an offline loopback HTTP provider through the real OpenAI-compatible
 * adapter, an injected deterministic CommandExecutorPort, or the real executor
 * with real local commands. No reference fakes are on the path.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  buildCommandEnvelope,
  newUuid,
  type CommandPayloads,
  type CommandType,
  type JsonValue,
  type StreamFrame,
} from "@violette/contracts";
import { SimulatedCrash } from "@violette/conformance";
import { PipeRpcClient, type VerificationCase } from "@violette/verification";
import {
  COMMAND_PROJECT_ID,
  COMMAND_VERSION,
  LEGACY_VERSION,
  afterAbort,
  approveTool,
  asEvents,
  assertNoDuplicateEventIds,
  assertSeqContiguous,
  buildCommandSummary,
  commandDirsFor,
  createDeterministicExecutor,
  delay,
  denyTool,
  eventIndexOf,
  eventsOfType,
  executeTool,
  failedOutcome,
  finishedOutcome,
  isProcessAlive,
  isRunWorkEvent,
  openCommandRuntime,
  outcomeUnknownOutcome,
  proposeApproveCommand,
  proposeCommand,
  shellNameForPlatform,
  startCommandRun,
  TestScriptedProvider,
  toolMessageContents,
  waitForCondition,
  type CommandCompositionFaults,
  type LooseEvent,
  type OpenedCommandRuntime,
  type ProviderRequestInfo,
} from "../support/command.js";

const REQUIREMENT =
  "C5 command tool — real A1-A4 composition integration (CMD-V01..V16, ADR-0006 §6.2)";

function nodeEval(script: string): string {
  return `node -e "${script}"`;
}

const HAPPY_COMMAND = nodeEval(
  "process.stdout.write('out-ok');process.stderr.write('err-ok')",
);
const NONZERO_COMMAND = nodeEval("process.stdout.write('exit7');process.exit(7)");
const DENY_MARKER_COMMAND = nodeEval(
  "require('fs').writeFileSync('denied-marker.txt','1')",
);
const TIMEOUT_COMMAND = nodeEval(
  "require('fs').writeFileSync('child.pid',String(process.pid));process.stdout.write('before-timeout');setTimeout(function(){},30000)",
);
const CANCEL_COMMAND = nodeEval(
  "require('fs').writeFileSync('started.pid',String(process.pid));process.stdout.write('started');setTimeout(function(){},30000)",
);
const CWD_COMMAND = nodeEval("process.stdout.write(process.cwd())");
const BIG_OUTPUT_COMMAND = nodeEval(
  "var s='a'.repeat(1572864);process.stdout.write(s);process.stderr.write('b'.repeat(1572864));",
);
const SECRET_COMMAND = nodeEval(
  [
    "var nl=String.fromCharCode(10);",
    "var s='OPENAI_API_KEY='+'sk'+'-'+'A'.repeat(24);",
    "var b='Bearer '+'B'.repeat(24);",
    "var p='password='+'C'.repeat(16);",
    "var f='x'.repeat(2500);",
    "process.stdout.write(s+' '+b+' '+p+nl+f);",
    "process.stderr.write('api_key='+'D'.repeat(20));",
    "process.stderr.write(nl);",
    "process.stderr.write(Buffer.from([255,254,65,66]));",
  ].join(""),
);
const ENV_COMMAND = nodeEval("process.stdout.write(JSON.stringify(process.env))");
const BATCH_ONE_COMMAND = nodeEval(
  "require('fs').writeFileSync('first-effect.txt','first');process.stdout.write('one')",
);
const BATCH_TWO_COMMAND = nodeEval(
  "process.stdout.write(require('fs').readFileSync('first-effect.txt','utf8'))",
);
const BATCH_DENY_ONE = nodeEval(
  "require('fs').writeFileSync('deny-one.txt','1')",
);
const BATCH_DENY_TWO = nodeEval(
  "require('fs').writeFileSync('deny-two.txt','1')",
);
const CRASH_MARKER_COMMAND = nodeEval(
  "require('fs').writeFileSync('crash-marker.txt','1')",
);
const PREFLIGHT_MARKER_COMMAND = nodeEval(
  "require('fs').writeFileSync('preflight-marker.txt','1')",
);

function assertVersionStamped(events: readonly LooseEvent[], version: string): void {
  for (const event of events) {
    if (event.type.startsWith("runtime.") || event.type.startsWith("canon.")) {
      assert.equal(event.schemaVersion, "2.0.0", `${event.type} is runtime-scoped 2.0.0`);
    } else {
      assert.equal(event.schemaVersion, version, `${event.type} is stamped ${version}`);
    }
  }
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

async function expectRejectionCode(
  action: Promise<unknown> | (() => Promise<unknown>),
  expected: string | readonly string[],
): Promise<void> {
  const codes = typeof expected === "string" ? [expected] : expected;
  let caught: unknown = null;
  try {
    await (typeof action === "function" ? action() : action);
  } catch (error) {
    caught = error;
  }
  assert.notEqual(caught, null, `expected rejection ${codes.join("/")} but the call succeeded`);
  const code = errorCodeOf(caught);
  assert.ok(
    code !== undefined && codes.includes(code),
    `expected error code ${codes.join("/")}, got ${String(code)}: ${
      caught instanceof Error ? caught.message : String(caught)
    }`,
  );
}

async function fileExists(absolute: string): Promise<boolean> {
  try {
    await readFile(absolute);
    return true;
  } catch {
    return false;
  }
}

async function readProjectFile(rt: OpenedCommandRuntime, relative: string): Promise<string | null> {
  try {
    return await readFile(path.join(rt.dirs.projectRoot, ...relative.split("/")), "utf8");
  } catch {
    return null;
  }
}

async function waitForApproval(
  rt: OpenedCommandRuntime,
  count: number,
  timeoutMs = 30_000,
): Promise<{ request: LooseEvent; proposed: LooseEvent; events: LooseEvent[] }> {
  await waitForCondition(
    async () => {
      const events = await rt.events();
      return eventsOfType(events, "tool.approval_requested").length >= count ? true : null;
    },
    `approval request #${count}`,
    timeoutMs,
  );
  const events = await rt.events();
  const requests = eventsOfType(events, "tool.approval_requested");
  const request = requests[count - 1];
  assert.ok(request, `approval request #${count} is missing`);
  const proposed = eventsOfType(events, "tool.proposed").find(
    (event) => event.payload.toolCallId === request.payload.toolCallId,
  );
  assert.ok(proposed, `proposal for approval request #${count} is missing`);
  return { request, proposed, events };
}

async function waitForRunCompleted(rt: OpenedCommandRuntime, timeoutMs = 30_000): Promise<void> {
  await waitForCondition(
    async () => {
      const events = await rt.events();
      return eventsOfType(events, "run.completed").length === 1 ? true : null;
    },
    "run.completed",
    timeoutMs,
  );
}

function assertNoWorkAfterTerminal(
  events: readonly LooseEvent[],
  terminalIndex: number,
  options: { allowReconciled?: boolean } = {},
): void {
  assert.ok(terminalIndex >= 0, "terminal run event is present");
  const after = events.slice(terminalIndex + 1).filter((event) => isRunWorkEvent(event.type));
  const allowed = options.allowReconciled === true
    ? after.filter((event) => event.type === "tool.reconciled")
    : [];
  const disallowed = after.filter((event) => !allowed.includes(event));
  assert.deepEqual(
    disallowed.map((event) => `${event.type}#${event.seq}`),
    [],
    "no run-work event follows the terminal run event (except REC-14 tool.reconciled)",
  );
}

function parseMetadataJson(content: string): Record<string, any> {
  const firstLine = content.split("\n", 1)[0];
  assert.ok(firstLine !== undefined, "projection content has a metadata line");
  return JSON.parse(firstLine) as Record<string, any>;
}

async function pathsEqual(left: string, right: string): Promise<boolean> {
  const realLeft = await realpath(left).catch(() => left);
  const realRight = await realpath(right).catch(() => right);
  const a = path.resolve(realLeft);
  const b = path.resolve(realRight);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function streamFramePayload(frame: StreamFrame): Record<string, any> {
  return frame.payload as unknown as Record<string, any>;
}

async function withProcessEnv<T>(
  overrides: Record<string, string>,
  run: () => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function rpcEnvelope<TType extends CommandType>(
  type: TType,
  payload: CommandPayloads[TType],
  projectId: string,
  taskId: string,
  runId: string | null,
  schemaVersion: string,
): JsonValue {
  return buildCommandEnvelope({
    type,
    payload,
    commandId: newUuid(),
    projectId,
    taskId,
    runId,
    timestamp: new Date().toISOString(),
    schemaVersion,
  }) as unknown as JsonValue;
}

async function collectRpcEvents(
  client: PipeRpcClient,
  headSeq: number,
): Promise<LooseEvent[]> {
  const subscription = await client.subscribe(-1);
  const events: unknown[] = [];
  try {
    for (let index = 0; index <= headSeq; index += 1) {
      events.push(await subscription.next(15_000));
    }
  } finally {
    await client.unsubscribe(subscription.subscriptionId).catch(() => undefined);
  }
  return asEvents(events);
}

export const commandCases: VerificationCase[] = [
  {
    id: "INT-CMD-01",
    title:
      "2.1.0 happy path: read -> command proposal -> user approval -> execute -> finished exit 0 -> run.completed",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V01", "TOOL-1", "TOOL-9", "TEX-13", "TEX-15", "ENV-10"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const rt = await openCommandRuntime({
        dir: ctx.tempDir,
        files: { "readme.txt": "hello\n" },
        providerScript: (request) => {
          if (request.callIndex === 0) {
            return {
              text: "Reading.",
              toolCalls: [
                { id: "p-read-1", name: "read", arguments: { path: "readme.txt" } },
              ],
            };
          }
          if (request.callIndex === 1) {
            return {
              text: "Running.",
              toolCalls: [
                {
                  id: "p-cmd-1",
                  name: "command",
                  arguments: { command: HAPPY_COMMAND, cwd: ".", timeoutMs: 30_000 },
                },
              ],
            };
          }
          return { text: "Completed." };
        },
      });
      try {
        const started = await startCommandRun(rt, { message: "read then run" });
        const runId = started.runId;
        await waitForApproval(rt, 1);
        assert.equal(rt.provider?.requests.length, 2, "read turn then command turn reached the provider");
        const readResult = toolMessageContents(rt.provider!.requests[1]!);
        assert.equal(readResult.length, 1);
        assert.equal(readResult[0], "hello\n");

        const pending = await rt.events();
        assertVersionStamped(pending, COMMAND_VERSION);
        const readFinished = eventsOfType(pending, "tool.finished").find(
          (event) => event.payload.toolName === "read",
        );
        assert.ok(readFinished, "the read finished before the command proposal");
        const proposed = eventsOfType(pending, "tool.proposed").find(
          (event) => event.payload.toolName === "command",
        );
        assert.ok(proposed);
        assert.equal(proposed.payload.origin, "provider");
        assert.equal(proposed.payload.providerToolCallId, "p-cmd-1");
        assert.equal(proposed.payload.targetPath, ".");
        assert.equal(proposed.payload.baseContentHash, null);
        assert.equal(typeof proposed.payload.proposalRef, "string");
        assert.ok(readFinished.seq < proposed.seq, "read precedes the command proposal");
        const approvalRequested = eventsOfType(pending, "tool.approval_requested")[0];
        assert.ok(approvalRequested);
        assert.equal(approvalRequested.payload.summary, "command (cwd: ., timeoutMs: 30000)");
        assert.equal(approvalRequested.payload.expiresAt, null);
        const proposalToolCallId = String(proposed.payload.toolCallId);
        assert.equal(
          eventsOfType(pending, "tool.started").filter(
            (event) => event.payload.toolCallId === proposalToolCallId,
          ).length,
          0,
          "no tool.started for the command before approval",
        );
        assert.equal(
          eventsOfType(pending, "tool.approved").filter(
            (event) => event.payload.toolCallId === proposalToolCallId,
          ).length,
          0,
        );
        assert.equal(JSON.stringify(pending).includes(HAPPY_COMMAND), false);
        assert.equal(JSON.stringify(pending).includes("out-ok"), false);
        const toolCallId = String(proposed.payload.toolCallId);
        const proposalHash = String(proposed.payload.proposalHash);

        await approveTool(rt, toolCallId, proposalHash);
        const executed = await executeTool(rt, toolCallId, proposalHash);
        assert.equal(executed.status, "succeeded");
        assert.equal(executed.toolName, "command");
        assert.equal(executed.error, null);
        assert.equal(executed.command?.exitCode, 0);
        assert.equal(executed.command?.termination, "exited");
        assert.equal(executed.command?.timeout, false);
        assert.equal(executed.command?.signal, null);
        assert.equal(executed.command?.cwd, ".");
        assert.equal(executed.command?.timeoutMs, 30_000);
        assert.equal(executed.command?.shell, shellNameForPlatform());
        assert.ok((executed.command?.durationMs ?? -1) >= 0);
        const stdoutRef = executed.command?.stdout.blob;
        const stderrRef = executed.command?.stderr.blob;
        assert.ok(stdoutRef);
        assert.ok(stderrRef);
        assert.equal(executed.command?.stdout.totalBytes, 6);
        assert.equal(executed.command?.stdout.truncated, false);
        assert.equal(executed.command?.stderr.totalBytes, 6);
        assert.equal(executed.command?.stderr.truncated, false);
        assert.equal((await rt.readBlob(stdoutRef.ref)).toString("utf8"), "out-ok");
        assert.equal((await rt.readBlob(stderrRef.ref)).toString("utf8"), "err-ok");

        await rt.provider!.waitForCallCount(3);
        await waitForRunCompleted(rt);
        assert.equal(rt.core.runState(), "completed");
        const events = await rt.events();
        assertSeqContiguous(events);
        assertNoDuplicateEventIds(events);
        assertVersionStamped(events, COMMAND_VERSION);
        const finished = eventsOfType(events, "tool.finished").find(
          (event) => event.payload.toolCallId === toolCallId,
        );
        assert.ok(finished);
        assert.equal(finished.payload.verification, "process_exit_observed");
        assert.equal(finished.payload.toolName, "command");
        assert.equal(finished.payload.command?.exitCode, 0);
        assert.equal(finished.payload.command?.termination, "exited");
        assert.equal(finished.payload.command?.timeout, false);
        assert.equal(finished.payload.postContentHash, null);
        assert.equal("stdoutText" in finished.payload.command, false);
        const approved = eventsOfType(events, "tool.approved").find(
          (event) => event.payload.toolCallId === toolCallId,
        );
        assert.equal(approved?.payload.approvedBy, "user");
        const projected = eventsOfType(events, "tool.result_projected").find(
          (event) => event.payload.toolCallId === toolCallId,
        );
        assert.ok(projected);
        assert.equal(projected.payload.toolName, "command");
        assert.equal(projected.payload.status, "succeeded");
        assert.ok(projected.payload.projectionBytes <= 4096);
        assert.equal(projected.payload.summary.includes("out-ok"), false);
        assert.equal(projected.payload.summary.includes(HAPPY_COMMAND), false);

        const finalToolMessages = toolMessageContents(rt.provider!.requests[2]!);
        assert.equal(finalToolMessages.length, 2, "read result and command projection reached the provider");
        const projectionContent = finalToolMessages[1];
        assert.ok(projectionContent);
        assert.ok(Buffer.byteLength(projectionContent, "utf8") <= 4096);
        for (const needle of [
          '"exitCode":0',
          '"termination":"exited"',
          '"timeout":false',
          '"durationMs"',
          '"signal":null',
          '"cwd":"."',
          '"timeoutMs":30000',
          '"shell":"' + shellNameForPlatform() + '"',
          "out-ok",
          "err-ok",
        ]) {
          assert.ok(
            projectionContent.includes(needle),
            `projection missing ${needle}: ${projectionContent}`,
          );
        }

        const frames = rt.frames();
        assert.ok(frames.some((frame) => frame.type === "provider.delta"));
        assert.ok(frames.some((frame) => frame.type === "provider.tool_call"));
        for (const frame of frames) {
          assert.equal(frame.schemaVersion, "2.1.0", `${frame.type} frame stamped with run version`);
          assert.equal(frame.runId, runId);
          assert.equal(frame.durable, false);
        }
        const toolCallFrames = frames.filter((frame) => frame.type === "provider.tool_call");
        assert.deepEqual(
          toolCallFrames.map((frame) => streamFramePayload(frame)["toolName"]),
          ["read", "command"],
        );
        assert.equal((await rt.verifyCanon()).ok, true);
        const canonText = await rt.readCanonText();
        assert.equal(canonText.includes("out-ok"), false);
        assert.equal(canonText.includes("err-ok"), false);
        assert.equal(canonText.includes(HAPPY_COMMAND), false);
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-02",
    title: "Non-zero exit is a finished/succeeded command with exitCode and the loop continues",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V01", "CMD-V15", "TEX-13"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const rt = await openCommandRuntime({
        dir: ctx.tempDir,
        providerScript: (request) => {
          if (request.callIndex === 0) {
            return {
              toolCalls: [
                {
                  id: "p-nonzero-1",
                  name: "command",
                  arguments: { command: NONZERO_COMMAND, cwd: ".", timeoutMs: 30_000 },
                },
              ],
            };
          }
          return { text: "loop continued after exit 7" };
        },
      });
      try {
        await startCommandRun(rt, { message: "run a command that exits 7" });
        const { proposed } = await waitForApproval(rt, 1);
        const toolCallId = String(proposed.payload.toolCallId);
        const proposalHash = String(proposed.payload.proposalHash);
        await approveTool(rt, toolCallId, proposalHash);
        const executed = await executeTool(rt, toolCallId, proposalHash);
        assert.equal(executed.status, "succeeded");
        assert.equal(executed.error, null);
        assert.equal(executed.command?.exitCode, 7);
        assert.equal(executed.command?.termination, "exited");
        assert.equal(executed.command?.timeout, false);
        const stdoutRef = executed.command?.stdout.blob;
        assert.ok(stdoutRef);
        assert.equal((await rt.readBlob(stdoutRef.ref)).toString("utf8"), "exit7");

        await rt.provider!.waitForCallCount(2);
        await waitForRunCompleted(rt);
        assert.equal(rt.core.runState(), "completed");
        const events = await rt.events();
        assertVersionStamped(events, COMMAND_VERSION);
        const finished = eventsOfType(events, "tool.finished").filter(
          (event) => event.payload.toolCallId === toolCallId,
        );
        assert.equal(finished.length, 1);
        assert.equal(finished[0]?.payload.verification, "process_exit_observed");
        assert.equal(finished[0]?.payload.command?.exitCode, 7);
        assert.equal(finished[0]?.payload.command?.termination, "exited");
        assert.equal(finished[0]?.payload.command?.timeout, false);
        assert.equal(eventsOfType(events, "tool.failed").length, 0);
        assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
        assert.equal(eventsOfType(events, "run.failed").length, 0);
        const projected = eventsOfType(events, "tool.result_projected").find(
          (event) => event.payload.toolCallId === toolCallId,
        );
        assert.equal(projected?.payload.status, "succeeded");
        assert.equal(projected?.payload.summary.includes("exit7"), false);

        // The provider received the non-zero exit metadata and the loop continued.
        const toolMessages = toolMessageContents(rt.provider!.requests[1]!);
        assert.equal(toolMessages.length, 1);
        assert.ok(toolMessages[0]?.includes('"exitCode":7'));
        assert.ok(toolMessages[0]?.includes('"termination":"exited"'));
        assert.ok(toolMessages[0]?.includes('"timeout":false'));
        assert.ok(toolMessages[0]?.includes('"durationMs"'));
        assert.ok(toolMessages[0]?.includes("exit7"));
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-03",
    title: "Denial is terminal (tool.denied, no spawn) and the approval oracle is never invoked for command",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V02", "CMD-V15", "TOOL-9"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const rt = await openCommandRuntime({ dir: ctx.tempDir });
      try {
        await startCommandRun(rt, { message: "propose then deny" });
        const provider = new TestScriptedProvider([
          {
            toolCall: {
              providerToolCallId: "p-cmd-deny",
              toolName: "command",
              arguments: { command: DENY_MARKER_COMMAND, cwd: ".", timeoutMs: 30_000 },
            },
          },
        ]);
        let oracleCalls = 0;
        const result = await rt.core.runAgentLoop(provider, {
          approve: () => {
            oracleCalls += 1;
            return true;
          },
        });
        assert.equal(result.status, "awaiting_approval");
        if (result.status !== "awaiting_approval") return;
        assert.equal(result.toolName, "command");
        assert.equal(oracleCalls, 0, "AgentLoopOptions.approve is never called for command");
        assert.equal(provider.calls.length, 1);
        const pending = await rt.events();
        const proposed = eventsOfType(pending, "tool.proposed").find(
          (event) => event.payload.toolName === "command",
        );
        assert.ok(proposed);
        assert.equal(proposed.payload.origin, "provider");
        const request = eventsOfType(pending, "tool.approval_requested")[0];
        assert.ok(request);
        assert.equal(request.payload.summary, "command (cwd: ., timeoutMs: 30000)");
        assert.equal(eventsOfType(pending, "tool.approved").length, 0);
        assert.equal(eventsOfType(pending, "tool.started").length, 0);
        const toolCallId = String(proposed.payload.toolCallId);
        const proposalHash = String(proposed.payload.proposalHash);

        await denyTool(rt, toolCallId, proposalHash);
        const afterDeny = await rt.events();
        const denied = eventsOfType(afterDeny, "tool.denied");
        assert.equal(denied.length, 1);
        assert.equal(denied[0]?.payload.toolCallId, toolCallId);
        assert.equal(denied[0]?.payload.deniedBy, "user");
        assert.equal(eventsOfType(afterDeny, "tool.started").length, 0);
        assert.equal(eventsOfType(afterDeny, "tool.finished").length, 0);
        assert.equal(eventsOfType(afterDeny, "tool.failed").length, 0);
        assert.equal(eventsOfType(afterDeny, "tool.outcome_unknown").length, 0);
        assert.equal(rt.core.toolState(toolCallId), "denied");
        assert.equal(await readProjectFile(rt, "denied-marker.txt"), null, "denied command never spawned");
        await expectRejectionCode(
          () => executeTool(rt, toolCallId, proposalHash),
          ["TOOL_NOT_APPROVED", "ILLEGAL_TRANSITION", "TOOL_ALREADY_FINISHED"],
        );
        assert.equal(eventsOfType(await rt.events(), "tool.started").length, 0);
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-04",
    title: "Timeout: COMMAND_TIMEOUT with bounded kill grace, tree reaped, run continues",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V03", "CMD-V05", "TEX-14"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const rt = await openCommandRuntime({ dir: ctx.tempDir });
      try {
        await startCommandRun(rt, { message: "run a command that times out" });
        const approval = await proposeApproveCommand(rt, {
          command: TIMEOUT_COMMAND,
          cwd: ".",
          timeoutMs: 1000,
        });
        const toolCallId = approval.toolCallId;
        const proposalHash = approval.proposalHash;
        const startedAt = Date.now();
        const executed = await executeTool(rt, toolCallId, proposalHash);
        const elapsedMs = Date.now() - startedAt;
        assert.equal(executed.status, "failed");
        assert.equal(executed.error?.code, "COMMAND_TIMEOUT");
        assert.equal(executed.error?.retryable, false);
        assert.equal(executed.command?.timeout, true);
        assert.equal(executed.command?.termination, "timed_out");
        assert.equal(executed.command?.exitCode, null);
        assert.equal(executed.command?.timeoutMs, 1000);
        assert.ok((executed.command?.durationMs ?? 0) >= 1000, "duration covers the timeout");
        assert.ok(
          (executed.command?.durationMs ?? 0) <= 10_000,
          "timeout includes bounded <=5s kill grace",
        );
        assert.ok(elapsedMs >= 1000 && elapsedMs <= 12_000, `elapsed ${elapsedMs}ms bounded`);
        const stdoutRef = executed.command?.stdout.blob;
        assert.ok(stdoutRef);
        assert.equal((await rt.readBlob(stdoutRef.ref)).toString("utf8"), "before-timeout");

        const events = await rt.events();
        assertVersionStamped(events, COMMAND_VERSION);
        const failed = eventsOfType(events, "tool.failed").filter(
          (event) => event.payload.toolCallId === toolCallId,
        );
        assert.equal(failed.length, 1);
        assert.equal(failed[0]?.payload.error.code, "COMMAND_TIMEOUT");
        assert.equal(failed[0]?.payload.stage, "post_start");
        assert.equal(failed[0]?.payload.sideEffectPossible, true);
        assert.equal(failed[0]?.payload.command?.timeout, true);
        assert.equal(failed[0]?.payload.command?.termination, "timed_out");
        assert.equal(eventsOfType(events, "tool.finished").length, 0);
        assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
        assert.equal(rt.core.toolState(toolCallId), "failed");
        assert.equal(rt.core.runState(), "running");

        // The shell/child tree was killed and reaped.
        const pidText = await readProjectFile(rt, "child.pid");
        assert.ok(pidText !== null, "the command recorded its pid");
        const pid = Number(pidText);
        assert.ok(Number.isInteger(pid) && pid > 0);
        await waitForCondition(
          async () => (isProcessAlive(pid) ? null : true),
          "timed-out command process reaped",
          5_000,
        );

        // A known failed outcome is not unresolved: the run continues.
        await rt.core.appendSessionSummary({
          summary: "after command timeout",
          contractVersion: COMMAND_VERSION,
        });
        await rt.core.completeRun();
        assert.equal(rt.core.runState(), "completed");
        assert.deepEqual(rt.core.unresolvedToolCallIds(), []);
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-05",
    title: "Cancel mid-command: run.cancel_requested -> terminal -> receipt -> run.cancelled, no post-terminal events",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V04", "CMD-V05", "TEX-14", "TRANS-11"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const rt = await openCommandRuntime({ dir: ctx.tempDir });
      try {
        const started = await startCommandRun(rt, { message: "cancel a running command" });
        const runId = started.runId;
        const approval = await proposeApproveCommand(rt, {
          command: CANCEL_COMMAND,
          cwd: ".",
          timeoutMs: 60_000,
        });
        const toolCallId = approval.toolCallId;
        const proposalHash = approval.proposalHash;
        const executePromise = executeTool(rt, toolCallId, proposalHash);
        await waitForCondition(
          async () => ((await readProjectFile(rt, "started.pid")) !== null ? true : null),
          "command start marker",
          20_000,
        );
        const runningEvents = await rt.events();
        assert.equal(
          eventsOfType(runningEvents, "tool.started").filter(
            (event) => event.payload.toolCallId === toolCallId,
          ).length,
          1,
          "tool.started was appended before cancellation",
        );
        assert.equal(rt.core.toolState(toolCallId), "executing");

        const cancelCommandId = "c5c5c5c5-c5c5-4c5c-8c5c-c5c5c5c5c5c5";
        const cancelled = await rt.core.cancel({
          reason: "stop command",
          commandId: cancelCommandId,
          contractVersion: COMMAND_VERSION,
        });
        const executed = await executePromise;
        assert.equal(cancelled.stage, "tool");
        assert.equal(cancelled.replayed, false);
        assert.equal(executed.status, "failed");
        assert.equal(executed.error?.code, "COMMAND_CANCELLED");
        assert.equal(executed.command?.termination, "cancelled");
        assert.equal(executed.command?.exitCode, null);
        assert.equal(executed.command?.timeout, false);
        assert.equal(rt.core.runState(), "cancelled");
        assert.equal(rt.core.toolState(toolCallId), "failed");
        assert.deepEqual(rt.core.unresolvedToolCallIds(), []);

        const events = await rt.events();
        assertVersionStamped(events, COMMAND_VERSION);
        const cancelRequestedIndex = eventIndexOf(events, (event) => event.type === "run.cancel_requested");
        const toolFailedIndex = eventIndexOf(
          events,
          (event) => event.type === "tool.failed" && event.payload.toolCallId === toolCallId,
        );
        const executeReceiptIndex = eventIndexOf(
          events,
          (event) =>
            event.type === "command.completed" &&
            event.payload.commandId === executed.commandId,
        );
        const cancelReceiptIndex = eventIndexOf(
          events,
          (event) =>
            event.type === "command.completed" &&
            event.payload.commandId === cancelCommandId,
        );
        const runCancelledIndex = eventIndexOf(events, (event) => event.type === "run.cancelled");
        assert.ok(cancelRequestedIndex >= 0);
        assert.ok(toolFailedIndex > cancelRequestedIndex, "cancel_requested precedes terminal tool outcome");
        assert.ok(executeReceiptIndex > toolFailedIndex);
        assert.ok(cancelReceiptIndex > executeReceiptIndex, "cancel receipt follows the execute receipt");
        assert.ok(runCancelledIndex > cancelReceiptIndex, "cancel receipt precedes run.cancelled");
        const failed = events[toolFailedIndex];
        assert.equal(failed?.payload.error.code, "COMMAND_CANCELLED");
        assert.equal(failed?.payload.stage, "post_start");
        assert.equal(failed?.payload.sideEffectPossible, true);
        assert.equal(eventsOfType(events, "tool.failed").length, 1);
        assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
        assert.equal(eventsOfType(events, "run.cancelled").length, 1);
        assert.equal(events[runCancelledIndex]?.payload.stage, "tool");
        assertNoWorkAfterTerminal(events, runCancelledIndex);
        assert.equal(
          events.slice(runCancelledIndex + 1).some((event) => event.type === "command.completed"),
          false,
          "no command receipt is appended after the terminal run event",
        );
        assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
        assert.equal(cancelled.stage, "tool");

        const pid = Number(await readProjectFile(rt, "started.pid"));
        assert.ok(Number.isInteger(pid) && pid > 0);
        await waitForCondition(
          async () => (isProcessAlive(pid) ? null : true),
          "cancelled command process reaped",
          5_000,
        );

        // Same commandId replay emits no durable events.
        const beforeReplay = (await rt.events()).length;
        const replay = await rt.core.cancel({
          reason: "stop command",
          commandId: cancelCommandId,
          contractVersion: COMMAND_VERSION,
        });
        assert.equal(replay.replayed, true);
        assert.equal((await rt.events()).length, beforeReplay);
        assert.ok(runId.length > 0);
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-06",
    title: "Timeout racing cancel: actual terminator chooses COMMAND_TIMEOUT while the run still cancels",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V16", "CMD-V04", "TEX-14"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      let enteredResolve!: () => void;
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      let signalAborted = false;
      const executor = createDeterministicExecutor(async (request: any) => {
        enteredResolve();
        await afterAbort(request);
        signalAborted = request.signal.aborted;
        const summary = await buildCommandSummary(request, {
          termination: "timed_out",
          timeout: true,
          exitCode: null,
          durationMs: 1000,
        });
        return failedOutcome(
          request,
          { code: "COMMAND_TIMEOUT", message: "command timed out" },
          summary,
        );
      });
      const rt = await openCommandRuntime({ dir: ctx.tempDir, commandExecutor: executor });
      try {
        await startCommandRun(rt, { message: "timeout races cancel" });
        const { toolCallId, proposalHash } = await proposeApproveCommand(rt, {
          command: "echo race",
          cwd: ".",
          timeoutMs: 1000,
        });
        const executePromise = executeTool(rt, toolCallId, proposalHash);
        await entered;
        await waitForCondition(
          async () => (eventsOfType(await rt.events(), "tool.started").length === 1 ? true : null),
          "tool.started before race cancel",
        );
        const cancelled = await rt.core.cancel({
          reason: "cancel races timeout",
          contractVersion: COMMAND_VERSION,
        });
        const executed = await executePromise;
        assert.equal(signalAborted, true);
        assert.equal(cancelled.stage, "tool");
        assert.equal(executed.status, "failed");
        assert.equal(executed.error?.code, "COMMAND_TIMEOUT");
        assert.equal(executed.command?.termination, "timed_out");
        assert.equal(executed.command?.timeout, true);
        assert.equal(executed.command?.exitCode, null);
        assert.equal(rt.core.runState(), "cancelled");
        const events = await rt.events();
        const failed = eventsOfType(events, "tool.failed");
        assert.equal(failed.length, 1);
        assert.equal(failed[0]?.payload.error.code, "COMMAND_TIMEOUT");
        assert.equal(eventsOfType(events, "run.cancelled").length, 1);
        assert.equal(eventsOfType(events, "run.cancelled")[0]?.payload.stage, "tool");
        const runCancelledIndex = eventIndexOf(events, (event) => event.type === "run.cancelled");
        assertNoWorkAfterTerminal(events, runCancelledIndex);
        assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-07",
    title: "Duplicate/replayed cancels are idempotent and emit no extra durable events",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V16", "TEX-14"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      let enteredResolve!: () => void;
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      const executor = createDeterministicExecutor(async (request: any) => {
        enteredResolve();
        await afterAbort(request);
        const summary = await buildCommandSummary(request, {
          termination: "cancelled",
          timeout: false,
          exitCode: null,
          durationMs: 50,
        });
        return failedOutcome(
          request,
          { code: "COMMAND_CANCELLED", message: "command was cancelled" },
          summary,
        );
      });
      const rt = await openCommandRuntime({ dir: ctx.tempDir, commandExecutor: executor });
      try {
        await startCommandRun(rt, { message: "duplicate cancel" });
        const { toolCallId, proposalHash } = await proposeApproveCommand(rt, {
          command: "echo duplicate-cancel",
          cwd: ".",
          timeoutMs: 30_000,
        });
        const executePromise = executeTool(rt, toolCallId, proposalHash);
        await entered;
        await waitForCondition(
          async () => (eventsOfType(await rt.events(), "tool.started").length === 1 ? true : null),
          "tool.started before duplicate cancel",
        );
        const cancelCommandId = "d7d7d7d7-d7d7-4d7d-8d7d-d7d7d7d7d7d7";
        const first = await rt.core.cancel({
          reason: "stop",
          commandId: cancelCommandId,
          contractVersion: COMMAND_VERSION,
        });
        await executePromise;
        assert.equal(first.replayed, false);
        const eventsAfterFirst = await rt.events();
        const countAfterFirst = eventsAfterFirst.length;
        assert.equal(eventsOfType(eventsAfterFirst, "run.cancelled").length, 1);
        assert.equal(
          eventsOfType(eventsAfterFirst, "command.completed").filter(
            (event) => event.payload.commandId === cancelCommandId,
          ).length,
          1,
        );

        const replay = await rt.core.cancel({
          reason: "stop",
          commandId: cancelCommandId,
          contractVersion: COMMAND_VERSION,
        });
        assert.equal(replay.replayed, true);
        assert.equal((await rt.events()).length, countAfterFirst);

        const freshId = await rt.core.cancel({
          reason: "stop again",
          commandId: "e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7",
          contractVersion: COMMAND_VERSION,
        });
        assert.equal(freshId.replayed, true);
        assert.equal((await rt.events()).length, countAfterFirst);
        assert.equal(
          eventsOfType(await rt.events(), "run.cancel_requested").length,
          eventsOfType(eventsAfterFirst, "run.cancel_requested").length,
          "duplicate cancels add no cancel_requested rows",
        );
        const runCancelledIndex = eventIndexOf(eventsAfterFirst, (event) => event.type === "run.cancelled");
        assertNoWorkAfterTerminal(eventsAfterFirst, runCancelledIndex);
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-08",
    title: "Kill failure -> tool.outcome_unknown(kill_failed) + run.blocked + user-only reconciliation",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V05", "CMD-V16", "REC-14", "REC-16", "TOOL-9"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const executor = createDeterministicExecutor(async (request: any) =>
        outcomeUnknownOutcome(request, "kill_failed"),
      );
      const dirs = await commandDirsFor(ctx.tempDir, path.join(ctx.tempDir, "project"));
      await writeFile(path.join(dirs.projectRoot, "readme.txt"), "hello\n", "utf8");
      let rt = await openCommandRuntime({
        dir: ctx.tempDir,
        dirs,
        commandExecutor: executor,
        interruptNonTerminalRunsOnInit: false,
      });
      try {
        await startCommandRun(rt, { message: "kill failure" });
        const { toolCallId, proposalHash } = await proposeApproveCommand(rt, {
          command: "echo kill-failure",
          cwd: ".",
          timeoutMs: 1000,
        });
        const executed = await executeTool(rt, toolCallId, proposalHash);
        assert.equal(executed.status, "outcome_unknown");
        assert.equal(executed.error, null);
        assert.equal(executed.command ?? null, null);
        assert.equal(rt.core.runState(), "blocked");
        assert.equal(rt.core.toolState(toolCallId), "outcome_unknown");
        assert.deepEqual(rt.core.unresolvedToolCallIds(), [toolCallId]);

        let events = await rt.events();
        assertVersionStamped(events, COMMAND_VERSION);
        const unknown = eventsOfType(events, "tool.outcome_unknown");
        assert.equal(unknown.length, 1);
        assert.equal(unknown[0]?.payload.reason, "kill_failed");
        assert.deepEqual(unknown[0]?.payload.evidence, {
          targetPath: ".",
          baseContentHash: null,
          plannedPostContentHash: null,
          observedContentHash: null,
          tempPresent: false,
          preImageRef: null,
        });
        const blocked = eventsOfType(events, "run.blocked");
        assert.equal(blocked.length, 1);
        assert.deepEqual(blocked[0]?.payload.toolCallIds, [toolCallId]);

        await expectRejectionCode(
          () => proposeCommand(rt, { command: "echo blocked", cwd: ".", timeoutMs: 1000 }),
          "RUN_BLOCKED",
        );

        // Reads stay available while the task has an unresolved command outcome.
        const readProposal = await rt.core.propose({
          toolName: "read",
          args: { path: "readme.txt" },
          contractVersion: COMMAND_VERSION,
        });
        assert.equal(readProposal.state, "approved");
        const readResult = await executeTool(rt, readProposal.toolCallId, readProposal.proposalHash);
        assert.equal(readResult.status, "succeeded");

        // Wrong-version reconcile is rejected with no row.
        const beforeMismatch = (await rt.events()).length;
        await expectRejectionCode(
          () =>
            rt.core.reconcile({
              toolCallId,
              resolution: "applied",
              decisionId: "wrong-version",
              contractVersion: LEGACY_VERSION,
            }),
          "SCHEMA_VERSION_UNSUPPORTED",
        );
        assert.equal((await rt.events()).length, beforeMismatch);

        // Restart without user reconciliation: the unresolved outcome is durable
        // and no automatic reconciliation occurs.
        await rt.dispose();
        rt = await openCommandRuntime({
          dir: ctx.tempDir,
          dirs,
          interruptNonTerminalRunsOnInit: false,
        });
        assert.equal(rt.core.toolState(toolCallId), "outcome_unknown");
        assert.deepEqual(rt.core.unresolvedToolCallIds(), [toolCallId]);
        assert.equal(eventsOfType(await rt.events(), "tool.reconciled").length, 0);

        const reconciled = await rt.core.reconcile({
          toolCallId,
          resolution: "applied",
          decisionId: "human-kill-1",
          note: "user confirmed the command effects",
          contractVersion: COMMAND_VERSION,
        });
        assert.equal(reconciled.mode, "user_decision");
        assert.equal(reconciled.resolution, "applied");
        assert.equal(reconciled.state, "reconciled_applied");
        assert.equal(rt.core.runState(), "running");
        assert.deepEqual(rt.core.unresolvedToolCallIds(), []);

        events = await rt.events();
        const reconciledEvent = eventsOfType(events, "tool.reconciled")[0];
        assert.ok(reconciledEvent);
        assert.equal(reconciledEvent.payload.mode, "user_decision");
        assert.equal(reconciledEvent.payload.decidedBy, "user");
        assert.equal(reconciledEvent.payload.resolution, "applied");
        assert.deepEqual(reconciledEvent.payload.evidence, {
          targetPath: ".",
          baseContentHash: null,
          plannedPostContentHash: null,
          observedContentHash: null,
          tempPresent: false,
          preImageRef: null,
        });
        assert.equal(eventsOfType(events, "run.unblocked").length, 1);
        // A new command can be proposed only after reconciliation.
        const next = await proposeCommand(rt, { command: "echo after-reconcile", cwd: ".", timeoutMs: 1000 });
        assert.equal(next.state, "awaiting_approval");
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-09",
    title: "Crash after tool.started -> outcome_unknown(crash_after_started) -> user-only reconcile",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V06", "CMD-V07", "REC-14", "REC-16"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const dirs = await commandDirsFor(ctx.tempDir, path.join(ctx.tempDir, "project"));
      await mkdir(path.join(dirs.projectRoot, "src"), { recursive: true });
      await writeFile(path.join(dirs.projectRoot, "src", "keep.txt"), "keep\n", "utf8");
      const faults: CommandCompositionFaults = {
        crashAt: "tool.after_started_persist",
        crash: (point: string): never => {
          throw new SimulatedCrash(point as never);
        },
        isCrash: (error: unknown): boolean => error instanceof SimulatedCrash,
      };
      let rt = await openCommandRuntime({
        dir: ctx.tempDir,
        dirs,
        faults,
        interruptNonTerminalRunsOnInit: false,
      });
      let toolCallId = "";
      let executeCommandId = "";
      try {
        await startCommandRun(rt, { message: "crash after started" });
        const approval = await proposeApproveCommand(rt, {
          command: CRASH_MARKER_COMMAND,
          cwd: "src",
          timeoutMs: 30_000,
        });
        toolCallId = approval.toolCallId;
        executeCommandId = "12121212-1212-4212-8212-121212121212";
        await assert.rejects(
          executeTool(rt, approval.toolCallId, approval.proposalHash, { commandId: executeCommandId }),
          (error: unknown) => error instanceof SimulatedCrash,
        );
        assert.equal(rt.core.toolState(toolCallId), "executing");
        const beforeRestart = await rt.events();
        assert.equal(
          eventsOfType(beforeRestart, "tool.started").filter(
            (event) => event.payload.toolCallId === toolCallId,
          ).length,
          1,
        );
        assert.equal(eventsOfType(beforeRestart, "tool.finished").length, 0);
        assert.equal(eventsOfType(beforeRestart, "tool.failed").length, 0);
        assert.equal(eventsOfType(beforeRestart, "tool.outcome_unknown").length, 0);
        assert.equal(
          await fileExists(path.join(dirs.projectRoot, "src", "crash-marker.txt")),
          false,
          "crash happened before the command spawned",
        );

        await rt.dispose();
        rt = await openCommandRuntime({
          dir: ctx.tempDir,
          dirs,
          interruptNonTerminalRunsOnInit: false,
        });
        assert.equal(rt.core.toolState(toolCallId), "outcome_unknown");
        assert.equal(rt.core.runState(), "blocked");
        assert.deepEqual(rt.core.unresolvedToolCallIds(), [toolCallId]);

        const events = await rt.events();
        assertVersionStamped(events, COMMAND_VERSION);
        const unknown = eventsOfType(events, "tool.outcome_unknown");
        assert.equal(unknown.length, 1);
        assert.equal(unknown[0]?.payload.reason, "crash_after_started");
        assert.equal(unknown[0]?.payload.toolCallId, toolCallId);
        assert.deepEqual(unknown[0]?.payload.evidence, {
          targetPath: "src",
          baseContentHash: null,
          plannedPostContentHash: null,
          observedContentHash: null,
          tempPresent: false,
          preImageRef: null,
        });
        const blocked = eventsOfType(events, "run.blocked");
        assert.ok(blocked.length >= 1);
        assert.ok(
          blocked.some((event) =>
            Array.isArray(event.payload.toolCallIds) &&
            event.payload.toolCallIds.includes(toolCallId),
          ),
        );
        const receipt = eventsOfType(events, "command.completed").find(
          (event) => event.payload.commandId === executeCommandId,
        );
        assert.equal(receipt?.payload.outcome, "unknown");
        assert.equal(await readProjectFile(rt, "src/crash-marker.txt"), null);

        await expectRejectionCode(
          () => proposeCommand(rt, { command: "echo blocked", cwd: "src", timeoutMs: 30_000 }),
          "RUN_BLOCKED",
        );

        const reconciled = await rt.core.reconcile({
          toolCallId,
          resolution: "not_applied",
          decisionId: "human-crash-1",
          note: "user confirmed no effects",
          contractVersion: COMMAND_VERSION,
        });
        assert.equal(reconciled.mode, "user_decision");
        assert.equal(reconciled.resolution, "not_applied");
        assert.equal(reconciled.state, "reconciled_not_applied");
        assert.equal(rt.core.runState(), "running");
        assert.deepEqual(rt.core.unresolvedToolCallIds(), []);
        const reconciledEvents = await rt.events();
        const reconciledEvent = eventsOfType(reconciledEvents, "tool.reconciled")[0];
        assert.ok(reconciledEvent);
        assert.equal(reconciledEvent.payload.mode, "user_decision");
        assert.equal(reconciledEvent.payload.decidedBy, "user");
        assert.equal(reconciledEvent.payload.resolution, "not_applied");
        assert.deepEqual(reconciledEvent.payload.evidence, {
          targetPath: "src",
          baseContentHash: null,
          plannedPostContentHash: null,
          observedContentHash: null,
          tempPresent: false,
          preImageRef: null,
        });
        assert.equal(eventsOfType(reconciledEvents, "run.unblocked").length, 1);
        const next = await proposeCommand(rt, { command: "echo after-crash", cwd: "src", timeoutMs: 30_000 });
        assert.equal(next.state, "awaiting_approval");
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-10",
    title:
      "Output caps: 1.5 MiB streams truncate to exact 1 MiB blobs, progress <=2 KiB/64 KiB, projection <=4 KiB",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V08", "TEX-15", "SEC-11"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const rt = await openCommandRuntime({
        dir: ctx.tempDir,
        providerScript: (request) =>
          request.callIndex === 0
            ? {
                toolCalls: [
                  {
                    id: "p-big-1",
                    name: "command",
                    arguments: { command: BIG_OUTPUT_COMMAND, cwd: ".", timeoutMs: 60_000 },
                  },
                ],
              }
            : { text: "big command done" },
      });
      try {
        const started = await startCommandRun(rt, { message: "big output" });
        const runId = started.runId;
        const { proposed } = await waitForApproval(rt, 1);
        const toolCallId = String(proposed.payload.toolCallId);
        const proposalHash = String(proposed.payload.proposalHash);
        await approveTool(rt, toolCallId, proposalHash);
        const executed = await executeTool(rt, toolCallId, proposalHash);
        assert.equal(executed.status, "succeeded");
        assert.equal(executed.error, null);
        assert.equal(executed.command?.exitCode, 0);
        assert.equal(executed.command?.termination, "exited");
        const summary = executed.command;
        assert.ok(summary);
        assert.equal(summary.stdout.totalBytes, 1_572_864);
        assert.equal(summary.stderr.totalBytes, 1_572_864);
        assert.equal(summary.stdout.truncated, true);
        assert.equal(summary.stderr.truncated, true);
        const stdoutBlob = summary.stdout.blob;
        const stderrBlob = summary.stderr.blob;
        assert.ok(stdoutBlob);
        assert.ok(stderrBlob);
        assert.equal(stdoutBlob.bytes, 1_048_576);
        assert.equal(stderrBlob.bytes, 1_048_576);
        assert.equal(stdoutBlob.hash.length, 64);
        const stdoutBytes = await rt.readBlob(stdoutBlob.ref);
        const stderrBytes = await rt.readBlob(stderrBlob.ref);
        assert.equal(stdoutBytes.length, 1_048_576);
        assert.equal(stderrBytes.length, 1_048_576);
        assert.equal(
          stdoutBytes.equals(Buffer.alloc(1_048_576, 0x61)),
          true,
          "stdout blob is the exact first 1 MiB of 'a'",
        );
        assert.equal(
          stderrBytes.equals(Buffer.alloc(1_048_576, 0x62)),
          true,
          "stderr blob is the exact first 1 MiB of 'b'",
        );
        assert.equal(existsSync(path.join(rt.dirs.blobDir, stdoutBlob.ref)), true);
        assert.equal(existsSync(path.join(rt.dirs.blobDir, stderrBlob.ref)), true);

        const progressFrames = rt.frames().filter((frame) => frame.type === "tool.progress");
        assert.ok(progressFrames.length > 0, "command progress frames were published");
        let aggregate = 0;
        const nextSeq: Record<string, number> = { stdout: 0, stderr: 0 };
        for (const frame of progressFrames) {
          assert.equal(frame.schemaVersion, "2.1.0");
          assert.equal(frame.durable, false);
          assert.equal(frame.runId, runId);
          const payload = streamFramePayload(frame);
          assert.equal(payload["toolCallId"], toolCallId);
          const message = String(payload["message"] ?? "");
          assert.ok(Buffer.byteLength(message, "utf8") <= 2048, "each progress frame <=2 KiB");
          aggregate += Buffer.byteLength(message, "utf8");
          const channel = String(payload["channel"]);
          assert.ok(channel === "stdout" || channel === "stderr");
          assert.equal(
            payload["chunkSeq"],
            nextSeq[channel],
            "chunkSeq is contiguous per channel from 0",
          );
          nextSeq[channel] = (nextSeq[channel] ?? 0) + 1;
        }
        assert.ok(aggregate <= 65_536, `stream aggregate ${aggregate} <= 64 KiB`);
        assert.ok((nextSeq["stdout"] ?? 0) + (nextSeq["stderr"] ?? 0) > 0);

        await rt.provider!.waitForCallCount(2);
        await waitForRunCompleted(rt);
        const content = toolMessageContents(rt.provider!.requests[1]!)[0];
        assert.ok(content);
        assert.ok(Buffer.byteLength(content, "utf8") <= 4096, "projection <=4 KiB");
        const metadata = parseMetadataJson(content);
        assert.equal(metadata["exitCode"], 0);
        assert.equal(metadata["termination"], "exited");
        assert.equal(metadata["timeout"], false);
        assert.equal(typeof metadata["durationMs"], "number");
        assert.equal(metadata["signal"], null);
        assert.equal(metadata["cwd"], ".");
        assert.equal(metadata["timeoutMs"], 60_000);
        assert.equal(metadata["stdout"]["totalBytes"], 1_572_864);
        assert.equal(metadata["stdout"]["truncated"], true);
        assert.equal(metadata["stdout"]["blob"]["bytes"], 1_048_576);
        assert.equal(metadata["stderr"]["totalBytes"], 1_572_864);
        assert.equal(metadata["stderr"]["truncated"], true);
        assert.ok(content.includes("a".repeat(100)));
        assert.ok(content.includes("b".repeat(100)));

        const events = await rt.events();
        assertVersionStamped(events, COMMAND_VERSION);
        const projected = eventsOfType(events, "tool.result_projected").find(
          (event) => event.payload.toolCallId === toolCallId,
        );
        assert.ok(projected);
        assert.ok(projected.payload.projectionBytes <= 4096);
        assert.ok(projected.payload.originalBytes >= projected.payload.projectionBytes);
        assert.equal(projected.payload.summary.includes("a".repeat(10)), false);
        const canonText = await rt.readCanonText();
        assert.equal(canonText.includes("a".repeat(128)), false);
        assert.equal(canonText.includes("b".repeat(128)), false);
        assert.equal((await rt.verifyCanon()).ok, true);
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-11",
    title:
      "Redaction: raw blobs exact, progress/projection/UI-facing surfaces redacted, Canon metadata-only",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V09", "SEC-11", "TEX-15"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const openaiSecret = "sk" + "-" + "A".repeat(24);
      const bearerSecret = "Bearer " + "B".repeat(24);
      const passwordSecret = "password=" + "C".repeat(16);
      const apiKeySecret = "api_key=" + "D".repeat(20);
      const rt = await openCommandRuntime({
        dir: ctx.tempDir,
        providerScript: (request) =>
          request.callIndex === 0
            ? {
                toolCalls: [
                  {
                    id: "p-secret-1",
                    name: "command",
                    arguments: { command: SECRET_COMMAND, cwd: ".", timeoutMs: 30_000 },
                  },
                ],
              }
            : { text: "secret done" },
      });
      try {
        await startCommandRun(rt, { message: "secret output" });
        const { proposed } = await waitForApproval(rt, 1);
        const toolCallId = String(proposed.payload.toolCallId);
        const proposalHash = String(proposed.payload.proposalHash);
        await approveTool(rt, toolCallId, proposalHash);
        const executed = await executeTool(rt, toolCallId, proposalHash);
        assert.equal(executed.status, "succeeded");
        assert.equal(executed.error, null);
        const stdoutBlob = executed.command?.stdout.blob;
        const stderrBlob = executed.command?.stderr.blob;
        assert.ok(stdoutBlob);
        assert.ok(stderrBlob);
        const stdoutRaw = (await rt.readBlob(stdoutBlob.ref)).toString("utf8");
        const stderrRaw = await rt.readBlob(stderrBlob.ref);
        assert.ok(stdoutRaw.includes(openaiSecret), "raw stdout is exact and unredacted");
        assert.ok(stdoutRaw.includes(bearerSecret));
        assert.ok(stdoutRaw.includes(passwordSecret));
        assert.ok(stdoutRaw.includes("x".repeat(2500)));
        assert.ok(stderrRaw.toString("utf8").includes(apiKeySecret));
        assert.equal(
          stderrRaw.includes(Buffer.from([255, 254, 65, 66])),
          true,
          "raw stderr keeps exact binary bytes",
        );

        const progressFrames = rt.frames().filter((frame) => frame.type === "tool.progress");
        assert.ok(progressFrames.length > 0);
        let sawRedactedMarker = false;
        for (const frame of progressFrames) {
          const payload = streamFramePayload(frame);
          const message = String(payload["message"] ?? "");
          assert.ok(Buffer.byteLength(message, "utf8") <= 2048);
          for (const secret of [openaiSecret, bearerSecret, passwordSecret, apiKeySecret]) {
            assert.equal(message.includes(secret), false, "progress chunk is redacted");
          }
          if (message.includes("[REDACTED:")) sawRedactedMarker = true;
        }
        assert.equal(sawRedactedMarker, true, "progress redaction markers are recorded");

        await rt.provider!.waitForCallCount(2);
        await waitForRunCompleted(rt);
        const content = toolMessageContents(rt.provider!.requests[1]!)[0];
        assert.ok(content);
        assert.ok(Buffer.byteLength(content, "utf8") <= 4096);
        for (const secret of [openaiSecret, bearerSecret, passwordSecret, apiKeySecret]) {
          assert.equal(content.includes(secret), false, "provider projection is redacted");
        }
        assert.ok(content.includes("[REDACTED:openai]"));
        assert.ok(content.includes("[REDACTED:bearer]"));
        assert.ok(content.includes("[REDACTED:assignment]"));
        assert.ok(content.includes('"exitCode":0'));
        assert.ok(content.includes("\uFFFD"), "binary output decodes with replacement characters");

        const events = await rt.events();
        assertVersionStamped(events, COMMAND_VERSION);
        const projected = eventsOfType(events, "tool.result_projected").find(
          (event) => event.payload.toolCallId === toolCallId,
        );
        assert.ok(projected);
        const redactions = projected.payload.redactions as string[];
        assert.ok(redactions.includes("openai"));
        assert.ok(redactions.includes("bearer"));
        assert.ok(redactions.includes("assignment"));
        const eventsJson = JSON.stringify(events);
        for (const secret of [openaiSecret, bearerSecret, passwordSecret, apiKeySecret]) {
          assert.equal(eventsJson.includes(secret), false, "Canon events never carry secrets");
        }
        assert.equal(eventsJson.includes("x".repeat(100)), false);
        const canonText = await rt.readCanonText();
        for (const secret of [openaiSecret, bearerSecret, passwordSecret, apiKeySecret]) {
          assert.equal(canonText.includes(secret), false);
        }
        assert.equal(canonText.includes("x".repeat(100)), false);
        assert.equal((await rt.verifyCanon()).ok, true);
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-12",
    title:
      "Environment isolation: child sees only the exact allowlist (no provider/automation/proxy/node env)",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V10", "SEC-10"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const sentinels: Record<string, string> = {
        OPENAI_API_KEY: "sentinel-openai-value",
        ANTHROPIC_API_KEY: "sentinel-anthropic-value",
        VIOLETTE_AUTOMATION_TOKEN: "sentinel-automation-token",
        VIOLETTE_E2E: "1",
        AWS_ACCESS_KEY_ID: "sentinel-aws-key",
        NODE_OPTIONS: "--no-warnings",
        HTTP_PROXY: "http://127.0.0.1:9",
        HTTPS_PROXY: "http://127.0.0.1:9",
        ALL_PROXY: "http://127.0.0.1:9",
        npm_config_registry: "http://127.0.0.1:9",
        SSH_AUTH_SOCK: "/tmp/sentinel-ssh.sock",
        GPG_AGENT_INFO: "/tmp/sentinel-gpg:1:1",
        CMD_VERIFY_SENTINEL: "sentinel-arbitrary",
        Http_Proxy: "http://127.0.0.1:9",
      };
      await withProcessEnv(sentinels, async () => {
        const rt = await openCommandRuntime({ dir: ctx.tempDir });
        try {
          await startCommandRun(rt, { message: "dump child env" });
          const { toolCallId, proposalHash } = await proposeApproveCommand(rt, {
            command: ENV_COMMAND,
            cwd: ".",
            timeoutMs: 30_000,
          });
          const executed = await executeTool(rt, toolCallId, proposalHash);
          assert.equal(executed.status, "succeeded");
          assert.equal(executed.command?.exitCode, 0);
          const outRef = executed.command?.stdout.blob;
          assert.ok(outRef);
          const raw = (await rt.readBlob(outRef.ref)).toString("utf8");
          const childEnv = JSON.parse(raw) as Record<string, string>;
          const allowed =
            process.platform === "win32"
              ? new Set([
                  "PATH",
                  "PATHEXT",
                  "SYSTEMROOT",
                  "WINDIR",
                  "SYSTEMDRIVE",
                  "COMSPEC",
                  "USERPROFILE",
                  "USERNAME",
                  "USERDOMAIN",
                  "APPDATA",
                  "LOCALAPPDATA",
                  "TEMP",
                  "TMP",
                  // cmd.exe/node synthesizes these standard non-secret
                  // variables when they are absent from the inherited env;
                  // they are platform-injected, never inherited secrets.
                  "HOMEDRIVE",
                  "HOMEPATH",
                  "LOGONSERVER",
                  "PROMPT",
                ])
              : new Set([
                  "PATH",
                  "HOME",
                  "USER",
                  "LOGNAME",
                  "LANG",
                  "LC_ALL",
                  "LC_CTYPE",
                  "TZ",
                  "TMPDIR",
                ]);
          const keys = Object.keys(childEnv);
          assert.ok(keys.length > 0, "the child environment is not empty");
          for (const key of keys) {
            const upper = key.toUpperCase();
            assert.equal(
              allowed.has(upper),
              true,
              `child environment leaked disallowed variable ${key}`,
            );
            assert.equal(upper.startsWith("VIOLETTE"), false);
          }
          for (const sentinel of Object.keys(sentinels)) {
            assert.equal(
              keys.some((key) => key.toUpperCase() === sentinel.toUpperCase()),
              false,
              `sentinel ${sentinel} is absent from the child environment`,
            );
          }
          const serialized = JSON.stringify(childEnv);
          for (const value of [
            "sentinel-openai-value",
            "sentinel-automation-token",
            "sentinel-aws-key",
            "--no-warnings",
            "sentinel-arbitrary",
            "sentinel-ssh.sock",
            "sentinel-gpg",
          ]) {
            assert.equal(serialized.includes(value), false, `sentinel value ${value} is absent`);
          }
          const parentPath = process.env["PATH"] ?? process.env["Path"] ?? "";
          const childPathKey = keys.find((key) => key.toUpperCase() === "PATH");
          assert.ok(childPathKey, "PATH is allowlisted and inherited");
          assert.equal(childEnv[childPathKey], parentPath);
        } finally {
          await rt.dispose();
        }
      });
    },
  },

  {
    id: "INT-CMD-13",
    title:
      "cwd preflight rejection (tool.failed stage preflight, no tool.started) and valid cwd execution",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V12", "CMD-V16", "TEX-13"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const rt = await openCommandRuntime({
        dir: ctx.tempDir,
        files: { "sub/hello.txt": "hi\n", "file.txt": "file-target\n" },
      });
      try {
        await startCommandRun(rt, { message: "cwd checks" });
        const preflightCases: Array<{ cwd: string; expectedCode: string }> = [
          { cwd: "missing-dir", expectedCode: "INVALID_PARAMS" },
          { cwd: "file.txt", expectedCode: "TARGET_NOT_FILE" },
        ];
        for (const item of preflightCases) {
          const startedBefore = eventsOfType(await rt.events(), "tool.started").length;
          const proposal = await proposeCommand(rt, {
            command: PREFLIGHT_MARKER_COMMAND,
            cwd: item.cwd,
            timeoutMs: 30_000,
          });
          assert.equal(proposal.state, "awaiting_approval");
          assert.equal(proposal.targetPath, item.cwd);
          await approveTool(rt, proposal.toolCallId, proposal.proposalHash);
          const executed = await executeTool(rt, proposal.toolCallId, proposal.proposalHash);
          assert.equal(executed.status, "failed");
          assert.equal(executed.error?.code, item.expectedCode);
          const events = await rt.events();
          const failed = eventsOfType(events, "tool.failed").filter(
            (event) => event.payload.toolCallId === proposal.toolCallId,
          );
          assert.equal(failed.length, 1);
          assert.equal(failed[0]?.payload.stage, "preflight");
          assert.equal(failed[0]?.payload.sideEffectPossible, false);
          assert.equal(failed[0]?.payload.command, null);
          assert.equal(failed[0]?.payload.error.code, item.expectedCode);
          assert.equal(
            eventsOfType(events, "tool.started").filter(
              (event) => event.payload.toolCallId === proposal.toolCallId,
            ).length,
            0,
            "preflight rejection writes no tool.started",
          );
          assert.equal(eventsOfType(events, "tool.started").length, startedBefore);
        }
        assert.equal(await readProjectFile(rt, "preflight-marker.txt"), null);

        const proposedBefore = eventsOfType(await rt.events(), "tool.proposed").length;
        for (const badCwd of ["../outside", "/outside", "C:/outside"]) {
          await expectRejectionCode(
            () => proposeCommand(rt, { command: "echo escape", cwd: badCwd, timeoutMs: 30_000 }),
            ["PATH_ESCAPE", "INVALID_PARAMS"],
          );
        }
        assert.equal(
          eventsOfType(await rt.events(), "tool.proposed").length,
          proposedBefore,
          "escaping/absolute cwd is rejected before a proposal is persisted",
        );

        const outside = path.join(ctx.tempDir, "outside-cwd");
        await mkdir(outside, { recursive: true });
        const linkPath = path.join(rt.dirs.projectRoot, "escape-link");
        let linkCreated = false;
        try {
          await symlink(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
          linkCreated = true;
        } catch {
          linkCreated = false;
        }
        if (linkCreated) {
          const proposal = await proposeCommand(rt, {
            command: "echo escape-link",
            cwd: "escape-link",
            timeoutMs: 30_000,
          });
          await approveTool(rt, proposal.toolCallId, proposal.proposalHash);
          const executed = await executeTool(rt, proposal.toolCallId, proposal.proposalHash);
          assert.equal(executed.status, "failed");
          assert.equal(executed.error?.code, "PATH_ESCAPE");
          const events = await rt.events();
          const failed = eventsOfType(events, "tool.failed").find(
            (event) => event.payload.toolCallId === proposal.toolCallId,
          );
          assert.equal(failed?.payload.stage, "preflight");
          assert.equal(failed?.payload.sideEffectPossible, false);
          assert.equal(
            eventsOfType(events, "tool.started").filter(
              (event) => event.payload.toolCallId === proposal.toolCallId,
            ).length,
            0,
          );
        }

        const proposal = await proposeCommand(rt, {
          command: CWD_COMMAND,
          cwd: "sub",
          timeoutMs: 30_000,
        });
        assert.equal(proposal.state, "awaiting_approval");
        assert.equal(proposal.targetPath, "sub");
        await approveTool(rt, proposal.toolCallId, proposal.proposalHash);
        const executed = await executeTool(rt, proposal.toolCallId, proposal.proposalHash);
        assert.equal(executed.status, "succeeded");
        assert.equal(executed.command?.cwd, "sub");
        const outRef = executed.command?.stdout.blob;
        assert.ok(outRef);
        const cwdOut = (await rt.readBlob(outRef.ref)).toString("utf8").trim();
        assert.equal(
          await pathsEqual(cwdOut, path.join(rt.dirs.projectRoot, "sub")),
          true,
          `command cwd ${cwdOut} is the task worktree subdirectory`,
        );
        const events = await rt.events();
        const proposedEvent = eventsOfType(events, "tool.proposed").find(
          (event) => event.payload.toolCallId === proposal.toolCallId,
        );
        assert.equal(proposedEvent?.payload.targetPath, "sub");
        const started = eventsOfType(events, "tool.started").find(
          (event) => event.payload.toolCallId === proposal.toolCallId,
        );
        assert.equal(started?.payload.targetPath, "sub");
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-14",
    title:
      "2.0.0 run: command proposal rejected TOOL_NOT_ALLOWED, version mismatch rejected, provider command call rejected before any frame",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V14", "CMD-V16", "ENV-10", "COMPAT-1"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const rt = await openCommandRuntime({
        dir: ctx.tempDir,
        files: { "readme.txt": "hello\n" },
      });
      try {
        await rt.core.startTask({
          objective: "legacy run",
          message: "legacy run",
          contractVersion: LEGACY_VERSION,
        });
        let events = await rt.events();
        assertVersionStamped(events, LEGACY_VERSION);
        assert.equal(eventsOfType(events, "run.started")[0]?.schemaVersion, "2.0.0");

        // Legacy read still works on a 2.0.0 run.
        const readProposal = await rt.core.propose({
          toolName: "read",
          args: { path: "readme.txt" },
          contractVersion: LEGACY_VERSION,
        });
        assert.equal(readProposal.state, "approved");
        const readExecuted = await executeTool(
          rt,
          readProposal.toolCallId,
          readProposal.proposalHash,
          { contractVersion: LEGACY_VERSION },
        );
        assert.equal(readExecuted.status, "succeeded");
        assert.equal(readExecuted.toolName, "read");

        const beforeEvents = await rt.events();
        const beforeCount = beforeEvents.length;
        const proposedBefore = eventsOfType(beforeEvents, "tool.proposed").length;
        await expectRejectionCode(
          () =>
            rt.core.propose({
              toolName: "command",
              args: { command: "echo nope", cwd: ".", timeoutMs: 30_000 },
              contractVersion: LEGACY_VERSION,
            }),
          "TOOL_NOT_ALLOWED",
        );
        assert.equal((await rt.events()).length, beforeCount, "disallowed command proposal writes no row");
        await expectRejectionCode(
          () =>
            rt.core.propose({
              toolName: "command",
              args: { command: "echo nope", cwd: ".", timeoutMs: 30_000 },
              contractVersion: COMMAND_VERSION,
            }),
          "SCHEMA_VERSION_UNSUPPORTED",
        );
        assert.equal((await rt.events()).length, beforeCount, "version mismatch writes no row");
        assert.equal(eventsOfType(await rt.events(), "tool.proposed").length, proposedBefore);

        const provider = new TestScriptedProvider([
          {
            toolCall: {
              providerToolCallId: "p-cmd-20",
              toolName: "command",
              arguments: { command: "echo nope" },
            },
          },
        ]);
        const turn = (await rt.core.startTurn(provider)) as {
          error?: { code?: string } | null;
          toolCall?: unknown;
          frames?: readonly StreamFrame[];
        };
        assert.equal(turn.error?.code, "TOOL_NOT_ALLOWED");
        assert.equal(turn.toolCall ?? null, null);
        assert.equal((turn.frames ?? []).length, 0);
        assert.deepEqual(
          provider.calls[0]?.tools.map((tool) => tool.name),
          ["read", "write", "edit"],
        );
        assert.equal(
          rt.frames().some((frame) => frame.type === "provider.tool_call"),
          false,
          "no provider.tool_call frame is emitted for command in a 2.0.0 run",
        );
        assert.equal(rt.frames().length, 0);
        events = await rt.events();
        assert.equal(
          eventsOfType(events, "tool.proposed").some(
            (event) => event.payload.toolName === "command",
          ),
          false,
        );
        assert.equal(eventsOfType(events, "provider.message_completed").length, 0);
        assert.equal(eventsOfType(events, "run.failed")[0]?.payload.error.code, "TOOL_NOT_ALLOWED");
        assert.equal(rt.core.runState(), "failed");
        assertVersionStamped(events, LEGACY_VERSION);
      } finally {
        await rt.dispose();
      }
    },
  },

  {
    id: "INT-CMD-15",
    title:
      "Sidecar initialize negotiation and JSON-RPC command propose: 2.0.0 rejects command, 2.1.0 accepts, mismatch rejected",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V14", "CMD-V16", "ENV-10", "RPC-2"],
    requires: { targetCapabilities: ["command"], sidecar: true },
    async run(ctx) {
      const createSidecar = ctx.composition.createSidecar;
      assert.ok(createSidecar !== undefined, "composition must expose createSidecar");
      const spec = await createSidecar({
        dir: ctx.tempDir,
        projectId: "violette-project",
        taskId: "task-1",
      });
      const client = PipeRpcClient.spawn(spec);
      try {
        const omitted = await client.request<any>("violette/initialize", {});
        assert.equal(omitted.contractVersion, "2.0.0");
        assert.equal(omitted.protocolVersion, "2.0");
        const legacy = await client.request<any>("violette/initialize", {
          contractVersion: "2.0.0",
          protocolVersion: "2.0",
        });
        assert.equal(legacy.contractVersion, "2.0.0");
        const modern = await client.request<any>("violette/initialize", {
          contractVersion: "2.1.0",
          protocolVersion: "2.0",
        });
        assert.equal(modern.contractVersion, "2.1.0");
        await assert.rejects(
          client.request("violette/initialize", { contractVersion: "3.0.0" }),
          (error: unknown) => errorCodeOf(error) === "SCHEMA_VERSION_UNSUPPORTED",
        );

        // 2.0.0 run rejects a command proposal with TOOL_NOT_ALLOWED and no row.
        const legacyStart = await client.request<any>("violette/command", {
          envelope: rpcEnvelope(
            "command.task.start",
            { objective: "legacy", message: "legacy run" },
            legacy.projectId,
            legacy.taskId,
            null,
            "2.0.0",
          ),
        });
        const headBeforeLegacy = (
          await client.request<any>("violette/initialize", { contractVersion: "2.0.0" })
        ).headSeq;
        await assert.rejects(
          client.request("violette/command", {
            envelope: rpcEnvelope(
              "command.tool.propose",
              {
                toolName: "command",
                arguments: { command: "echo nope", cwd: ".", timeoutMs: 30_000 },
              } as never,
              legacy.projectId,
              legacy.taskId,
              legacyStart.runId,
              "2.0.0",
            ),
          }),
          (error: unknown) => {
            assert.equal(errorCodeOf(error), "TOOL_NOT_ALLOWED");
            assert.equal(
              (error as { details?: Record<string, unknown> }).details?.["contractVersion"],
              "2.0.0",
            );
            return true;
          },
        );
        const headAfterLegacyReject = (
          await client.request<any>("violette/initialize", { contractVersion: "2.0.0" })
        ).headSeq;
        assert.equal(headAfterLegacyReject, headBeforeLegacy, "rejected 2.0.0 command proposal writes no row");
        // Terminalize the legacy run before starting a 2.1.0 run on the task.
        const legacyCancel = await client.request<any>("violette/command", {
          envelope: rpcEnvelope(
            "command.run.cancel",
            { reason: "legacy probe finished" },
            legacy.projectId,
            legacy.taskId,
            legacyStart.runId,
            "2.0.0",
          ),
        });
        assert.equal(typeof legacyCancel.seq, "number");

        // 2.1.0 run accepts the full command flow through JSON-RPC.
        const modernStart = await client.request<any>("violette/command", {
          envelope: rpcEnvelope(
            "command.task.start",
            { objective: "modern", message: "run a command" },
            modern.projectId,
            modern.taskId,
            null,
            "2.1.0",
          ),
        });
        const proposal = await client.request<any>("violette/command", {
          envelope: rpcEnvelope(
            "command.tool.propose",
            {
              toolName: "command",
              arguments: { command: HAPPY_COMMAND, cwd: ".", timeoutMs: 30_000 },
            } as never,
            modern.projectId,
            modern.taskId,
            modernStart.runId,
            "2.1.0",
          ),
        });
        assert.equal(proposal.state, "awaiting_approval");
        assert.equal(proposal.toolName, "command");
        assert.equal(proposal.targetPath, ".");
        await client.request("violette/command", {
          envelope: rpcEnvelope(
            "command.tool.decide",
            {
              toolCallId: proposal.toolCallId,
              proposalHash: proposal.proposalHash,
              decision: "approve",
              approvalId: newUuid(),
              reason: null,
            },
            modern.projectId,
            modern.taskId,
            modernStart.runId,
            "2.1.0",
          ),
        });
        const executed = await client.request<any>("violette/command", {
          envelope: rpcEnvelope(
            "command.tool.execute",
            { toolCallId: proposal.toolCallId, proposalHash: proposal.proposalHash },
            modern.projectId,
            modern.taskId,
            modernStart.runId,
            "2.1.0",
          ),
        });
        assert.equal(executed.status, "succeeded");
        assert.equal(executed.command?.exitCode, 0);
        assert.equal(executed.command?.termination, "exited");

        // A 2.0.0 envelope targeting an existing 2.1.0 run is a version mismatch with no row.
        const headBeforeMismatch = (
          await client.request<any>("violette/initialize", { contractVersion: "2.1.0" })
        ).headSeq;
        await assert.rejects(
          client.request("violette/command", {
            envelope: rpcEnvelope(
              "command.tool.propose",
              { toolName: "read", arguments: { path: "readme.txt" } } as never,
              modern.projectId,
              modern.taskId,
              modernStart.runId,
              "2.0.0",
            ),
          }),
          (error: unknown) => errorCodeOf(error) === "SCHEMA_VERSION_UNSUPPORTED",
        );
        const headAfterMismatch = (
          await client.request<any>("violette/initialize", { contractVersion: "2.1.0" })
        ).headSeq;
        assert.equal(headAfterMismatch, headBeforeMismatch, "version mismatch writes no row");

        const head = (
          await client.request<any>("violette/initialize", { contractVersion: "2.1.0" })
        ).headSeq;
        const events = await collectRpcEvents(client, head);
        assert.equal(events.find((event) => event.type === "runtime.started")?.schemaVersion, "2.0.0");
        const legacyEvents = events.filter((event) => event.runId === legacyStart.runId);
        assert.ok(legacyEvents.length > 0);
        for (const event of legacyEvents) {
          assert.equal(event.schemaVersion, "2.0.0", `${event.type} legacy run row`);
        }
        assert.equal(
          legacyEvents.some((event) => event.type === "tool.proposed"),
          false,
          "legacy run never emits a command proposal",
        );
        const modernEvents = events.filter((event) => event.runId === modernStart.runId);
        assert.ok(modernEvents.length > 0);
        for (const event of modernEvents) {
          assert.equal(event.schemaVersion, "2.1.0", `${event.type} modern run row`);
        }
        const proposed = modernEvents.find(
          (event) => event.type === "tool.proposed" && event.payload.toolName === "command",
        );
        assert.ok(proposed);
        assert.equal(proposed.payload.targetPath, ".");
        assert.equal(proposed.payload.baseContentHash, null);
        const approval = modernEvents.find((event) => event.type === "tool.approval_requested");
        assert.equal(approval?.payload.summary, "command (cwd: ., timeoutMs: 30000)");
        const finished = modernEvents.find((event) => event.type === "tool.finished");
        assert.equal(finished?.payload.verification, "process_exit_observed");
        assert.equal(finished?.payload.command?.exitCode, 0);
        assert.equal(JSON.stringify(events).includes(HAPPY_COMMAND), false);
        assert.equal(JSON.stringify(events).includes("out-ok"), false);
      } finally {
        await client.close().catch(() => undefined);
        client.child.kill();
        await rm(`${ctx.tempDir}-storage`, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  },

  {
    id: "INT-CMD-16",
    title:
      "Stream frames and tool.progress are stamped with the run version and late progress is dropped",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V08", "CMD-V16", "ENV-10"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      let releaseResolve!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      let enteredResolve!: () => void;
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      let savedProgress: ((chunk: unknown) => void) | undefined;
      const executor = createDeterministicExecutor(async (request: any) => {
        enteredResolve();
        savedProgress = request.onProgress;
        request.onProgress?.({ channel: "stdout", chunkSeq: 0, message: "chunk-0" });
        request.onProgress?.({ channel: "stderr", chunkSeq: 0, message: "err-0" });
        request.onProgress?.({ channel: "stdout", chunkSeq: 1, message: "chunk-1" });
        await gate;
        const summary = await buildCommandSummary(request, {
          exitCode: 0,
          termination: "exited",
          timeout: false,
          stdout: { data: "done" },
          stderr: { data: "" },
        });
        return finishedOutcome(request, summary);
      });
      const rt = await openCommandRuntime({ dir: ctx.tempDir, commandExecutor: executor });
      try {
        const started = await startCommandRun(rt, { message: "progress frames" });
        const runId = started.runId;
        const { toolCallId, proposalHash } = await proposeApproveCommand(rt, {
          command: "echo progress",
          cwd: ".",
          timeoutMs: 30_000,
        });
        const executePromise = executeTool(rt, toolCallId, proposalHash);
        await entered;
        await waitForCondition(
          async () => (eventsOfType(await rt.events(), "tool.started").length === 1 ? true : null),
          "tool.started before progress",
        );
        const frames = await waitForCondition(
          async () => {
            const current = rt.frames().filter((frame) => frame.type === "tool.progress");
            return current.length === 3 ? current : null;
          },
          "three tool.progress frames",
        );
        assert.deepEqual(
          frames.map((frame) => {
            const payload = streamFramePayload(frame);
            return [
              payload["message"],
              payload["toolCallId"],
              payload["channel"],
              payload["chunkSeq"],
            ];
          }),
          [
            ["chunk-0", toolCallId, "stdout", 0],
            ["err-0", toolCallId, "stderr", 0],
            ["chunk-1", toolCallId, "stdout", 1],
          ],
        );
        for (let index = 0; index < frames.length; index += 1) {
          const frame = frames[index]!;
          assert.equal(frame.type, "tool.progress");
          assert.equal(frame.schemaVersion, "2.1.0");
          assert.equal(frame.durable, false);
          assert.equal(frame.runId, runId);
          assert.equal(frame.projectId, rt.projectId);
          assert.equal(frame.taskId, rt.taskId);
          assert.equal(frame.frameSeq, index);
          if (index > 0) assert.notEqual(frame.frameId, frames[index - 1]?.frameId);
        }

        const note = await rt.core.appendSessionSummary({
          summary: "note during command",
          contractVersion: COMMAND_VERSION,
        });
        assert.ok(note.seq >= 0);
        releaseResolve();
        const executed = await executePromise;
        assert.equal(executed.status, "succeeded");
        assert.equal(executed.command?.exitCode, 0);
        const eventsAfter = await rt.events();
        const startedIndex = eventIndexOf(
          eventsAfter,
          (event) => event.type === "tool.started" && event.payload.toolCallId === toolCallId,
        );
        const noteIndex = eventIndexOf(
          eventsAfter,
          (event) =>
            event.type === "session.summary_appended" &&
            event.payload.summary === "note during command",
        );
        const finishedIndex = eventIndexOf(
          eventsAfter,
          (event) => event.type === "tool.finished" && event.payload.toolCallId === toolCallId,
        );
        assert.ok(
          startedIndex >= 0 && noteIndex > startedIndex && finishedIndex > noteIndex,
          "the runtime lock is released during command execution",
        );
        const frameCountAfterTerminal = rt.frames().length;
        savedProgress?.({ channel: "stdout", chunkSeq: 2, message: "late" });
        assert.equal(rt.frames().length, frameCountAfterTerminal, "late progress after terminal is dropped");
        for (const frame of rt.frames()) {
          assert.equal(frame.schemaVersion, "2.1.0", `${frame.type} is stamped with the run version`);
        }
        assert.equal((await rt.verifyCanon()).ok, true);
      } finally {
        await rt.dispose();
      }

      // A 2.0.0 run stamps its provider stream frames 2.0.0.
      const legacy = await openCommandRuntime({ dir: path.join(ctx.tempDir, "legacy") });
      try {
        await legacy.core.startTask({
          objective: "legacy stream",
          message: "legacy stream",
          contractVersion: LEGACY_VERSION,
        });
        const provider = new TestScriptedProvider([{ text: "legacy stream" }]);
        const turn = (await legacy.core.startTurn(provider)) as {
          message?: string | null;
          frames?: readonly StreamFrame[];
        };
        assert.equal(turn.message, "legacy stream");
        assert.ok((turn.frames ?? []).length > 0);
        for (const frame of turn.frames ?? []) {
          assert.equal(frame.schemaVersion, "2.0.0");
        }
        const deltaFrames = legacy.frames().filter((frame) => frame.type === "provider.delta");
        assert.ok(deltaFrames.length > 0);
        for (const frame of deltaFrames) {
          assert.equal(frame.schemaVersion, "2.0.0");
        }
        assertVersionStamped(await legacy.events(), LEGACY_VERSION);
      } finally {
        await legacy.dispose();
      }
    },
  },

  {
    id: "INT-CMD-17",
    title:
      "Two tasks run commands in their own worktree cwd; absolute paths in command text remain allowed (non-claim)",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V12", "TEX-13", "SEC-10"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const repo = path.join(ctx.tempDir, "repo");
      await mkdir(repo, { recursive: true });
      const git = (args: readonly string[]): void => {
        const result = spawnSync("git", [...args], {
          cwd: repo,
          encoding: "utf8",
          shell: false,
          windowsHide: true,
        });
        if (result.status !== 0) {
          throw new Error(`git ${args.join(" ")} failed: ${result.stderr ?? ""}`);
        }
      };
      git(["init", "-b", "main"]);
      git(["config", "user.email", "c5-verification@violette.invalid"]);
      git(["config", "user.name", "C5 Verification"]);
      git(["config", "core.autocrlf", "false"]);
      await writeFile(path.join(repo, "README.md"), "initial\n", "utf8");
      git(["add", "."]);
      git(["commit", "-m", "initial"]);
      const worktreeA = path.join(ctx.tempDir, "worktree-a");
      const worktreeB = path.join(ctx.tempDir, "worktree-b");
      git(["worktree", "add", worktreeA, "-b", "task-a"]);
      git(["worktree", "add", worktreeB, "-b", "task-b"]);
      await writeFile(path.join(worktreeA, "identity.txt"), "worktree-a", "utf8");
      await writeFile(path.join(worktreeB, "identity.txt"), "worktree-b", "utf8");
      const dirsA = await commandDirsFor(path.join(ctx.tempDir, "runtime-a"), worktreeA);
      const dirsB = await commandDirsFor(path.join(ctx.tempDir, "runtime-b"), worktreeB);
      const rtA = await openCommandRuntime({
        dir: dirsA.root,
        dirs: dirsA,
        projectId: COMMAND_PROJECT_ID,
        taskId: "task-a",
        branchId: "task-a",
      });
      const rtB = await openCommandRuntime({
        dir: dirsB.root,
        dirs: dirsB,
        projectId: COMMAND_PROJECT_ID,
        taskId: "task-b",
        branchId: "task-b",
      });
      try {
        const runA = await startCommandRun(rtA, { message: "task A cwd" });
        const runB = await startCommandRun(rtB, { message: "task B cwd" });
        const approvalA = await proposeApproveCommand(rtA, { command: CWD_COMMAND, cwd: ".", timeoutMs: 30_000 });
        const approvalB = await proposeApproveCommand(rtB, { command: CWD_COMMAND, cwd: ".", timeoutMs: 30_000 });
        const execA = await executeTool(rtA, approvalA.toolCallId, approvalA.proposalHash);
        const execB = await executeTool(rtB, approvalB.toolCallId, approvalB.proposalHash);
        assert.equal(execA.status, "succeeded");
        assert.equal(execB.status, "succeeded");
        assert.equal(execA.command?.cwd, ".");
        assert.equal(execB.command?.cwd, ".");
        const outA = (await rtA.readBlob(execA.command!.stdout.blob!.ref)).toString("utf8");
        const outB = (await rtB.readBlob(execB.command!.stdout.blob!.ref)).toString("utf8");
        assert.equal(await pathsEqual(outA, worktreeA), true, `A command cwd ${outA} is worktree A`);
        assert.equal(await pathsEqual(outB, worktreeB), true, `B command cwd ${outB} is worktree B`);
        assert.equal(await pathsEqual(worktreeA, worktreeB), false);

        const refA = execA.command!.stdout.blob!.ref;
        const refB = execB.command!.stdout.blob!.ref;
        assert.equal(existsSync(path.join(dirsA.blobDir, refA)), true);
        assert.equal(existsSync(path.join(dirsB.blobDir, refA)), false, "A's blob is not in B's blob store");
        assert.equal(existsSync(path.join(dirsB.blobDir, refB)), true);
        assert.equal(existsSync(path.join(dirsA.blobDir, refB)), false, "B's blob is not in A's blob store");
        const canonA = await rtA.readCanonText();
        const canonB = await rtB.readCanonText();
        assert.equal(canonA.includes("worktree-b"), false);
        assert.equal(canonB.includes("worktree-a"), false);
        assert.equal(eventsOfType(await rtA.events(), "run.started")[0]?.runId, runA.runId);
        assert.equal(eventsOfType(await rtB.events(), "run.started")[0]?.runId, runB.runId);

        // Documented non-claim: absolute paths in the command string are not
        // prevented and cwd remains bookkeeping, not confinement.
        const absolutePath = path.join(worktreeB, "identity.txt").split(path.sep).join("/");
        const absoluteRead = await proposeApproveCommand(rtA, {
          command: nodeEval(`process.stdout.write(require('fs').readFileSync('${absolutePath}','utf8'))`),
          cwd: ".",
          timeoutMs: 30_000,
        });
        const execAbs = await executeTool(rtA, absoluteRead.toolCallId, absoluteRead.proposalHash);
        assert.equal(execAbs.status, "succeeded", "absolute path inside the command string is allowed by design");
        const absOutRef = execAbs.command!.stdout.blob!.ref;
        assert.equal((await rtA.readBlob(absOutRef)).toString("utf8"), "worktree-b");
        assert.equal(execAbs.command?.cwd, ".");
        assert.equal((await rtA.verifyCanon()).ok, true);
        assert.equal((await rtB.verifyCanon()).ok, true);
      } finally {
        await rtA.dispose();
        await rtB.dispose();
      }
    },
  },

  {
    id: "INT-CMD-18",
    title:
      "Multi-call provider batch: commands serialize with separate approvals; denial prevents later calls",
    layer: "integration",
    requirement: REQUIREMENT,
    invariants: ["CMD-V11", "TEX-14", "RUN-10"],
    requires: { targetCapabilities: ["command"] },
    async run(ctx) {
      const callCounts = new Map<string, number>();
      const providerScript = (request: ProviderRequestInfo) => {
        const key = request.userText.includes("[batch-deny]") ? "deny" : "exec";
        const count = callCounts.get(key) ?? 0;
        callCounts.set(key, count + 1);
        if (key === "exec") {
          if (count === 0) {
            return {
              toolCalls: [
                {
                  id: "p-batch-1",
                  name: "command",
                  arguments: { command: BATCH_ONE_COMMAND, cwd: ".", timeoutMs: 30_000 },
                },
                {
                  id: "p-batch-2",
                  name: "command",
                  arguments: { command: BATCH_TWO_COMMAND, cwd: ".", timeoutMs: 30_000 },
                },
              ],
            };
          }
          return { text: "batch complete" };
        }
        if (count === 0) {
          return {
            toolCalls: [
              {
                id: "p-deny-1",
                name: "command",
                arguments: { command: BATCH_DENY_ONE, cwd: ".", timeoutMs: 30_000 },
              },
              {
                id: "p-deny-2",
                name: "command",
                arguments: { command: BATCH_DENY_TWO, cwd: ".", timeoutMs: 30_000 },
              },
            ],
          };
        }
        return { text: "deny batch should not resume" };
      };
      const rt = await openCommandRuntime({ dir: ctx.tempDir, providerScript });
      try {
        await startCommandRun(rt, { message: "[batch-exec] two commands" });
        const first = await waitForApproval(rt, 1);
        const firstProposed = first.proposed;
        assert.equal(firstProposed.payload.providerToolCallId, "p-batch-1");
        assert.equal(first.request.payload.summary, "command (cwd: ., timeoutMs: 30000)");
        let events = await rt.events();
        assert.equal(eventsOfType(events, "tool.proposed").length, 1, "only the first batch call is proposed");
        assert.equal(eventsOfType(events, "tool.started").length, 0);
        const id1 = String(firstProposed.payload.toolCallId);
        const hash1 = String(firstProposed.payload.proposalHash);
        await approveTool(rt, id1, hash1);
        const exec1 = await executeTool(rt, id1, hash1);
        assert.equal(exec1.status, "succeeded");
        assert.equal((await rt.readBlob(exec1.command!.stdout.blob!.ref)).toString("utf8"), "one");
        assert.equal(await readProjectFile(rt, "first-effect.txt"), "first");

        const second = await waitForApproval(rt, 2);
        const secondProposed = second.proposed;
        assert.equal(secondProposed.payload.providerToolCallId, "p-batch-2");
        assert.equal(second.request.payload.summary, "command (cwd: ., timeoutMs: 30000)");
        assert.notEqual(secondProposed.payload.toolCallId, firstProposed.payload.toolCallId);
        assert.notEqual(secondProposed.payload.proposalHash, firstProposed.payload.proposalHash);
        events = await rt.events();
        assert.equal(eventsOfType(events, "tool.proposed").length, 2);
        const id2 = String(secondProposed.payload.toolCallId);
        const hash2 = String(secondProposed.payload.proposalHash);
        const finished1Index = eventIndexOf(
          events,
          (event) => event.type === "tool.finished" && event.payload.toolCallId === id1,
        );
        const proposed2Index = eventIndexOf(
          events,
          (event) => event.type === "tool.proposed" && event.payload.toolCallId === id2,
        );
        assert.ok(
          finished1Index >= 0 && proposed2Index > finished1Index,
          "the second proposal follows the first terminal outcome",
        );
        assert.equal(
          eventsOfType(events, "tool.started").filter(
            (event) => event.payload.toolCallId === id2,
          ).length,
          0,
          "the second command has not started before its own approval",
        );

        await approveTool(rt, id2, hash2);
        const exec2 = await executeTool(rt, id2, hash2);
        assert.equal(exec2.status, "succeeded");
        assert.equal(
          (await rt.readBlob(exec2.command!.stdout.blob!.ref)).toString("utf8"),
          "first",
          "the second command sees the first command's effect",
        );
        await rt.provider!.waitForCallCount(2);
        await waitForRunCompleted(rt);
        events = await rt.events();
        assertVersionStamped(events, COMMAND_VERSION);
        const projected = eventsOfType(events, "tool.result_projected");
        assert.equal(projected.length, 2);
        const approved = eventsOfType(events, "tool.approved");
        assert.equal(approved.length, 2);
        assert.equal(approved.every((event) => event.payload.approvedBy === "user"), true);
        const started1 = eventIndexOf(
          events,
          (event) => event.type === "tool.started" && event.payload.toolCallId === id1,
        );
        const finished1 = eventIndexOf(
          events,
          (event) => event.type === "tool.finished" && event.payload.toolCallId === id1,
        );
        const proposed2 = eventIndexOf(
          events,
          (event) => event.type === "tool.proposed" && event.payload.toolCallId === id2,
        );
        const started2 = eventIndexOf(
          events,
          (event) => event.type === "tool.started" && event.payload.toolCallId === id2,
        );
        const finished2 = eventIndexOf(
          events,
          (event) => event.type === "tool.finished" && event.payload.toolCallId === id2,
        );
        assert.ok(
          started1 >= 0 &&
            started1 < finished1 &&
            finished1 < proposed2 &&
            proposed2 < started2 &&
            started2 < finished2,
          "batch commands are strictly serialized",
        );
        const finalToolMessages = toolMessageContents(rt.provider!.requests[1]!);
        assert.equal(finalToolMessages.length, 2);
        for (const content of finalToolMessages) {
          assert.ok(content.includes('"exitCode":0'));
        }

        // Denying the first batch call prevents all later calls from running.
        await startCommandRun(rt, { message: "[batch-deny] two commands" });
        const deniedApproval = await waitForApproval(rt, 3);
        assert.equal(deniedApproval.proposed.payload.providerToolCallId, "p-deny-1");
        const thirdId = String(deniedApproval.proposed.payload.toolCallId);
        const thirdHash = String(deniedApproval.proposed.payload.proposalHash);
        await denyTool(rt, thirdId, thirdHash);
        await delay(300);
        const afterDeny = await rt.events();
        assert.equal(eventsOfType(afterDeny, "tool.denied").length, 1);
        assert.equal(
          eventsOfType(afterDeny, "tool.proposed").length,
          3,
          "later batch calls are never proposed after denial",
        );
        assert.equal(
          eventsOfType(afterDeny, "tool.started").length,
          2,
          "no denied-batch command started",
        );
        assert.equal(await readProjectFile(rt, "deny-one.txt"), null);
        assert.equal(await readProjectFile(rt, "deny-two.txt"), null);
      } finally {
        await rt.dispose();
      }
    },
  },
];
