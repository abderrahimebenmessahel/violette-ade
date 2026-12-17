import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  AutomationClient,
  AutomationClientError,
  automationError,
} from "@novaade/automation-api";
import {
  createAutomationServer,
  sanitizeCommandOutcome,
  type AutomationBackendSnapshot,
  type AutomationControlBinding,
  type AutomationReadBackend,
} from "@novaade/automation-api/server";
import {
  buildCommandEnvelope,
  type CommandPayloads,
  type CommandType,
  type JsonValue,
} from "@novaade/contracts";
import {
  PipeRpcClient,
  readStoredCanonRows,
  type PipeInitializeResult,
  type PipeSubscription,
  type SidecarSpawnSpec,
} from "@novaade/verification";

const repoRoot = path.resolve(process.cwd());
const sidecarPath = path.join(repoRoot, "packages", "runtime-host", "dist", "bin", "sidecar.js");
const e2eCompositionPath = path.join(
  repoRoot,
  "packages",
  "skeleton-composition",
  "dist-e2e",
  "index.js",
);

type RawEvent = Record<string, unknown> & { payload?: Record<string, unknown> };

interface ToolRecord {
  toolCallId: string;
  providerToolCallId: string | null;
  runId: string;
  toolName: string;
  targetPath: string;
  phase: string;
  proposalHash: string;
  baseContentHash: string | null;
  approvedBy?: string;
  approvalId?: string;
  postContentHash?: string | null;
  preImageRef?: string | null;
  directorySync?: string;
  verification?: string;
  error?: unknown;
  sideEffectPossible?: boolean;
  stage?: string;
  summary?: string;
  proposedSeq: number;
  projection?: Record<string, unknown>;
  [key: string]: unknown;
}

interface RunRecord {
  runId: string;
  objective: string;
  startedAt: string;
  phase: string;
  turnsCompleted: number | null;
  cancelStage: string | null;
  error: unknown;
  lastSeq: number;
}

/**
 * Test-only backend bridge built on the real A3 sidecar client/pipe protocol.
 * It is not an in-process RuntimeCore and not a second production control
 * path: it spawns the real sidecar binary with the designated E2E composition
 * and speaks the frozen JSON-RPC command boundary.
 */
class RealSidecarTestBackend {
  readonly projectRoot: string;
  readonly storageRoot: string;
  readonly canonDir: string;
  readonly blobDir: string;
  readonly projectId = "automation-test-proj";
  readonly taskId = "main";
  readonly branchId = "main";
  readonly events: RawEvent[] = [];
  readonly listeners = new Set<(event: unknown) => void>();
  private readonly client: PipeRpcClient;
  private init: PipeInitializeResult | null = null;
  private subscription: PipeSubscription | null = null;
  private closed = false;
  private seqWaiters: Array<{ target: number; resolve: () => void }> = [];
  private readonly startedAt = Date.now();

  private constructor(dir: string) {
    this.projectRoot = path.join(dir, "project");
    this.storageRoot = path.join(dir, "state", "projects", this.projectId);
    this.canonDir = path.join(this.storageRoot, "canon");
    this.blobDir = path.join(this.storageRoot, "blobs");
    fs.mkdirSync(this.projectRoot, { recursive: true });
    fs.mkdirSync(this.canonDir, { recursive: true });
    fs.mkdirSync(this.blobDir, { recursive: true });
    const provider = JSON.stringify({
      providerId: "novaade-e2e-local",
      model: "deterministic-local",
      transport: "fake",
      maxOutputBytes: 65_536,
    });
    const spec: SidecarSpawnSpec = {
      command: process.execPath,
      args: [
        sidecarPath,
        "--storage-root",
        this.storageRoot,
        "--canon-dir",
        this.canonDir,
        "--blob-dir",
        this.blobDir,
        "--project-root",
        this.projectRoot,
        "--project",
        this.projectId,
        "--task",
        this.taskId,
        "--branch",
        this.branchId,
        "--composition",
        e2eCompositionPath,
        "--subscription-queue",
        "512",
        "--max-frame-bytes",
        "1048576",
        "--provider",
        provider,
      ],
      cwd: this.projectRoot,
    };
    this.client = PipeRpcClient.spawn(spec);
  }

  static async start(dir: string): Promise<RealSidecarTestBackend> {
    assert.equal(fs.existsSync(sidecarPath), true, `missing sidecar at ${sidecarPath}`);
    assert.equal(
      fs.existsSync(e2eCompositionPath),
      true,
      `missing E2E composition at ${e2eCompositionPath}`,
    );
    const backend = new RealSidecarTestBackend(dir);
    const init = await backend.client.initialize();
    backend.init = init;
    const subscription = await backend.client.subscribe(-1);
    backend.subscription = subscription;
    void backend.pump();
    await backend.waitForSeq(init.headSeq, 30_000);
    return backend;
  }

  private async pump(): Promise<void> {
    const subscription = this.subscription;
    if (subscription === null) return;
    for (;;) {
      if (this.closed) return;
      try {
        // Short bounded wait so test teardown does not leave a long timer
        // keeping the process alive; there is no polling for event content.
        const event = await subscription.next(250);
        if (this.closed) return;
        this.accept(event as unknown as RawEvent);
      } catch (error) {
        if (this.closed) return;
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("timed out waiting for an event")) continue;
        return;
      }
    }
  }

  private accept(raw: RawEvent): void {
    this.events.push(raw);
    const seq = typeof raw["seq"] === "number" ? raw["seq"] : -1;
    for (const waiter of [...this.seqWaiters]) {
      if (seq >= waiter.target) {
        this.seqWaiters = this.seqWaiters.filter(entry => entry !== waiter);
        waiter.resolve();
      }
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(raw);
      } catch {
        // A subscriber failure in the test harness must not break the pump.
      }
    }
  }

  private waitForSeq(target: number, timeoutMs: number): Promise<void> {
    const latest = this.latestSeq();
    if (latest >= target) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter = { target, resolve };
      this.seqWaiters.push(waiter);
      const timer = setTimeout(() => {
        this.seqWaiters = this.seqWaiters.filter(entry => entry !== waiter);
        reject(new Error(`timed out waiting for sidecar seq ${target}`));
      }, timeoutMs);
      const original = waiter.resolve;
      waiter.resolve = () => {
        clearTimeout(timer);
        original();
      };
    });
  }

  private latestSeq(): number {
    for (let index = this.events.length - 1; index >= 0; index -= 1) {
      const seq = this.events[index]?.["seq"];
      if (typeof seq === "number") return seq;
    }
    return -1;
  }

  private project(): { runs: RunRecord[]; tools: Record<string, ToolRecord>; runtime: Record<string, unknown>; currentRunId: string | null } {
    const runs = new Map<string, RunRecord>();
    const tools = new Map<string, ToolRecord>();
    const runtime: Record<string, unknown> = {
      runtimeId: null,
      previousRuntimeId: null,
      restarted: false,
      recoveredTools: 0,
      unresolvedOutcomes: 0,
      platform: null,
      nodeVersion: null,
      pid: null,
    };
    for (const raw of this.events) {
      const type = raw["type"];
      const payload = (raw["payload"] ?? {}) as Record<string, unknown>;
      const seq = typeof raw["seq"] === "number" ? raw["seq"] : -1;
      const runId = typeof raw["runId"] === "string" ? raw["runId"] : null;
      if (type === "runtime.started") {
        runtime["runtimeId"] = payload["runtimeId"];
        runtime["platform"] = payload["platform"];
        runtime["nodeVersion"] = payload["nodeVersion"];
        runtime["pid"] = payload["pid"];
        runtime["restarted"] = false;
      } else if (type === "runtime.restarted") {
        runtime["runtimeId"] = payload["runtimeId"];
        runtime["previousRuntimeId"] = payload["previousRuntimeId"];
        runtime["recoveredTools"] = payload["recoveredTools"];
        runtime["unresolvedOutcomes"] = payload["unresolvedOutcomes"];
        runtime["restarted"] = true;
      }
      if (type === "run.started" && runId !== null) {
        runs.set(runId, {
          runId,
          objective: String(payload["objective"] ?? ""),
          startedAt: typeof raw["timestamp"] === "string" ? raw["timestamp"] : "",
          phase: "running",
          turnsCompleted: null,
          cancelStage: null,
          error: null,
          lastSeq: seq,
        });
      }
      const run = runId === null ? undefined : runs.get(runId);
      if (run !== undefined) {
        run.lastSeq = seq;
        if (type === "run.completed") {
          run.phase = "completed";
          run.turnsCompleted = typeof payload["turnsCompleted"] === "number" ? payload["turnsCompleted"] : null;
        } else if (type === "run.failed") {
          run.phase = "failed";
          run.error = payload["error"] ?? null;
        } else if (type === "run.cancelled") {
          run.phase = "cancelled";
          run.cancelStage = typeof payload["stage"] === "string" ? payload["stage"] : null;
        } else if (type === "run.cancel_requested" && run.phase === "running") {
          run.phase = "cancelling";
        }
      }
      if (type === "tool.proposed" && typeof payload["toolCallId"] === "string") {
        const toolCallId = payload["toolCallId"];
        tools.set(toolCallId, {
          toolCallId,
          providerToolCallId:
            typeof payload["providerToolCallId"] === "string" ? payload["providerToolCallId"] : null,
          runId: runId ?? "",
          toolName: String(payload["toolName"] ?? "unknown"),
          targetPath: String(payload["targetPath"] ?? ""),
          phase: "proposed",
          proposalHash: String(payload["proposalHash"] ?? ""),
          baseContentHash:
            typeof payload["baseContentHash"] === "string" ? payload["baseContentHash"] : null,
          proposedSeq: seq,
        });
      }
      const toolCallId = typeof payload["toolCallId"] === "string" ? payload["toolCallId"] : null;
      if (toolCallId !== null) {
        const tool = tools.get(toolCallId);
        if (tool !== undefined) {
          if (type === "tool.approval_requested") {
            tool.phase = "awaiting_approval";
            tool.summary = typeof payload["summary"] === "string" ? payload["summary"] : tool.summary;
          } else if (type === "tool.approved") {
            tool.phase = "approved";
            tool.approvedBy = typeof payload["approvedBy"] === "string" ? payload["approvedBy"] : undefined;
            tool.approvalId = typeof payload["approvalId"] === "string" ? payload["approvalId"] : undefined;
          } else if (type === "tool.denied") {
            tool.phase = "denied";
          } else if (type === "tool.cancelled") {
            tool.phase = "cancelled";
          } else if (type === "tool.aborted") {
            tool.phase = "aborted";
          } else if (type === "tool.started") {
            tool.phase = "executing";
            tool.preImageRef = typeof payload["preImageRef"] === "string" ? payload["preImageRef"] : tool.preImageRef;
          } else if (type === "tool.finished") {
            tool.phase = "succeeded";
            tool.postContentHash =
              typeof payload["postContentHash"] === "string" ? payload["postContentHash"] : tool.postContentHash;
            tool.directorySync = typeof payload["directorySync"] === "string" ? payload["directorySync"] : undefined;
            tool.verification = typeof payload["verification"] === "string" ? payload["verification"] : undefined;
          } else if (type === "tool.failed") {
            tool.phase = "failed";
            tool.error = payload["error"] ?? null;
            tool.sideEffectPossible = payload["sideEffectPossible"] === true;
            tool.stage = typeof payload["stage"] === "string" ? payload["stage"] : undefined;
          } else if (type === "tool.outcome_unknown") {
            tool.phase = "outcome_unknown";
            tool.unknownReason = payload["reason"];
            tool.unknownEvidence = payload["evidence"];
          } else if (type === "tool.reconciled") {
            tool.phase = "reconciled";
            tool.reconciled = {
              mode: payload["mode"],
              resolution: payload["resolution"],
              decidedBy: payload["decidedBy"],
              decisionId: payload["decisionId"],
              evidence: payload["evidence"],
            };
          } else if (type === "tool.result_projected") {
            tool.projection = {
              toolCallId,
              providerToolCallId: payload["providerToolCallId"],
              toolName: payload["toolName"],
              status: payload["status"],
              originalHash: payload["originalHash"],
              projectionHash: payload["projectionHash"],
              originalBytes: payload["originalBytes"],
              projectionBytes: payload["projectionBytes"],
              truncated: payload["truncated"],
              redactions: payload["redactions"],
              summary: payload["summary"],
            };
          }
        }
      }
    }
    let currentRunId: string | null = null;
    for (const run of runs.values()) {
      if (run.phase !== "completed" && run.phase !== "failed" && run.phase !== "cancelled") {
        currentRunId = run.runId;
      }
    }
    if (currentRunId === null) {
      const list = [...runs.values()];
      currentRunId = list.length > 0 ? list[list.length - 1]?.runId ?? null : null;
    }
    return { runs: [...runs.values()], tools: Object.fromEntries(tools), runtime, currentRunId };
  }

  private tool(callId: string): ToolRecord | null {
    const projected = this.project();
    return projected.tools[callId] ?? null;
  }

  private projection(): AutomationBackendSnapshot {
    const projected = this.project();
    const lastSeq = this.latestSeq();
    const pendingApprovals: Record<string, unknown>[] = [];
    const unresolvedOutcomes: Record<string, unknown>[] = [];
    for (const tool of Object.values(projected.tools)) {
      if (tool.phase === "awaiting_approval") {
        pendingApprovals.push({
          toolCallId: tool.toolCallId,
          runId: tool.runId,
          proposalHash: tool.proposalHash,
          summary: tool.summary ?? `${tool.toolName} ${tool.targetPath}`,
          targetPath: tool.targetPath,
          toolName: tool.toolName,
          baseContentHash: tool.baseContentHash,
          expiresAt: null,
          requestedSeq: tool.proposedSeq,
        });
      }
      if (tool.phase === "outcome_unknown") {
        unresolvedOutcomes.push({
          toolCallId: tool.toolCallId,
          runId: tool.runId,
          proposalHash: tool.proposalHash,
          reason: tool.unknownReason ?? "unknown",
          evidence: tool.unknownEvidence ?? {},
          unknownSeq: lastSeq,
        });
      }
    }
    const provider =
      this.init === null
        ? null
        : ((this.init as unknown as Record<string, unknown>)["provider"] ?? null);
    return {
      project: {
        root: this.projectRoot,
        projectId: this.projectId,
        taskId: this.taskId,
        branchId: this.branchId,
        displayName: "automation-test",
      },
      connection: {
        status: "ready",
        pid: this.client.child.pid ?? null,
        contractVersion: this.init?.contractVersion ?? "2.0.0",
        protocolVersion: this.init?.protocolVersion ?? "2.0",
        headSeq: lastSeq,
        sessionId: this.init?.sessionId ?? null,
        lastError: null,
        lastExit: null,
        provider,
      },
      backend: {
        backendPid: process.pid,
        backendBootId: "real-sidecar-test-boot",
        startedAt: this.startedAt,
        appVersion: "0.1.0",
        electronVersion: null,
        nodeVersion: process.version,
      },
      task: {
        contractVersion: this.init?.contractVersion ?? "2.0.0",
        projectId: this.projectId,
        taskId: this.taskId,
        lastSeq,
        events: this.events,
        runs: projected.runs,
        tools: projected.tools,
        pendingApprovals,
        unresolvedOutcomes,
        runtime: projected.runtime,
        currentRunId: projected.currentRunId,
        duplicatesIgnored: 0,
        outOfOrderBuffered: 0,
      },
      e2e: { enabled: true, build: true, root: this.projectRoot },
    };
  }

  readBackend(): AutomationReadBackend {
    return {
      snapshot: () => this.projection(),
      providerSettings: async () => ({
        configured: false,
        saved: false,
        credentialStatus: "not-configured",
        keychainAvailable: true,
        provider: null,
      }),
      getReview: async () => {
        throw automationError("TOOL_NOT_FOUND", "review is not implemented in the test bridge");
      },
      onDurableEvent: listener => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
    };
  }

  private async command<T extends CommandType>(
    type: T,
    payload: CommandPayloads[T],
    runId: string | null,
  ): Promise<unknown> {
    const commandId = randomUUID();
    const envelope = buildCommandEnvelope({
      type,
      payload,
      commandId,
      projectId: this.projectId,
      taskId: this.taskId,
      runId,
      timestamp: new Date().toISOString(),
    });
    try {
      const result = await this.client.request("novaade/command", {
        envelope: envelope as unknown as JsonValue,
      });
      const replayed =
        typeof result === "object" &&
        result !== null &&
        (result as { replayed?: unknown }).replayed === true;
      return { ok: true, commandId, result, replayed };
    } catch (error) {
      const failure = error as { code?: unknown; message?: unknown; retryable?: unknown };
      return {
        ok: false,
        commandId,
        error: {
          code: typeof failure.code === "string" ? failure.code : "INTERNAL_ERROR",
          message: typeof failure.message === "string" ? failure.message : "sidecar command failed",
          retryable: typeof failure.retryable === "boolean" ? failure.retryable : false,
        },
      };
    }
  }

  controlBinding(): AutomationControlBinding {
    return {
      methods: {
        startTask: async params => {
          const message = typeof params["message"] === "string" ? params["message"] : "";
          const objective = typeof params["objective"] === "string" ? params["objective"] : "";
          const outcome = await this.command(
            "command.task.start",
            { objective: objective.length > 0 ? objective : message, message },
            null,
          );
          return sanitizeCommandOutcome(outcome);
        },
        cancelRun: async params => {
          const projected = this.project();
          if (projected.currentRunId === null) {
            return sanitizeCommandOutcome({
              ok: false,
              commandId: null,
              error: { code: "RUN_NOT_FOUND", message: "no active run", retryable: false },
            });
          }
          const reason = typeof params["reason"] === "string" ? params["reason"] : null;
          return sanitizeCommandOutcome(
            await this.command("command.run.cancel", { reason }, projected.currentRunId),
          );
        },
        decideTool: async params => {
          const toolCallId = typeof params["toolCallId"] === "string" ? params["toolCallId"] : "";
          const proposalHash = typeof params["proposalHash"] === "string" ? params["proposalHash"] : "";
          const decision = params["decision"] === "deny" ? "deny" : "approve";
          const reason = typeof params["reason"] === "string" ? params["reason"] : null;
          const tool = this.tool(toolCallId);
          if (tool === null) {
            return sanitizeCommandOutcome({
              ok: false,
              commandId: null,
              error: { code: "TOOL_NOT_FOUND", message: "unknown tool", retryable: false },
            });
          }
          return sanitizeCommandOutcome(
            await this.command(
              "command.tool.decide",
              { toolCallId, proposalHash, decision, approvalId: null, reason },
              tool.runId,
            ),
          );
        },
        executeTool: async params => {
          const toolCallId = typeof params["toolCallId"] === "string" ? params["toolCallId"] : "";
          const proposalHash = typeof params["proposalHash"] === "string" ? params["proposalHash"] : "";
          const tool = this.tool(toolCallId);
          if (tool === null) {
            return sanitizeCommandOutcome({
              ok: false,
              commandId: null,
              error: { code: "TOOL_NOT_FOUND", message: "unknown tool", retryable: false },
            });
          }
          return sanitizeCommandOutcome(
            await this.command(
              "command.tool.execute",
              { toolCallId, proposalHash },
              tool.runId,
            ),
          );
        },
        reconcileTool: async params => {
          const toolCallId = typeof params["toolCallId"] === "string" ? params["toolCallId"] : "";
          const tool = this.tool(toolCallId);
          if (tool === null) {
            return sanitizeCommandOutcome({
              ok: false,
              commandId: null,
              error: { code: "TOOL_NOT_FOUND", message: "unknown tool", retryable: false },
            });
          }
          const resolution = params["resolution"] === "applied" ? "applied" : "not_applied";
          const decisionId = typeof params["decisionId"] === "string" ? params["decisionId"] : "";
          const note = typeof params["note"] === "string" ? params["note"] : null;
          return sanitizeCommandOutcome(
            await this.command(
              "command.tool.reconcile",
              { toolCallId, resolution, decisionId, note },
              tool.runId,
            ),
          );
        },
        restartSidecar: async () => {
          throw automationError("AUTOMATION_UNAVAILABLE", "not implemented in the test bridge");
        },
        restartBackend: async () => {
          throw automationError("AUTOMATION_UNAVAILABLE", "not implemented in the test bridge");
        },
        armNamedFault: async () => {
          throw automationError("AUTOMATION_UNAVAILABLE", "not implemented in the test bridge");
        },
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    try {
      await this.client.close(5_000);
    } catch {
      // Best effort test cleanup.
    }
    for (const waiter of this.seqWaiters.splice(0)) {
      waiter.resolve();
    }
  }
}

test(
  "E2E automation control reaches the real A3 sidecar and produces real durable Canon events",
  { timeout: 120_000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "novaade-automation-sidecar-"));
    let backend: RealSidecarTestBackend | null = null;
    let server: ReturnType<typeof createAutomationServer> | null = null;
    let client: AutomationClient | null = null;
    try {
      backend = await RealSidecarTestBackend.start(dir);
      const readBackend = backend.readBackend();
      const control = backend.controlBinding();
      server = createAutomationServer({
        stateDir: path.join(dir, "app-state"),
        profile: "e2e",
        build: { e2e: true },
        adapter: "novaade-automation-adapter-readonly",
        backend: readBackend,
        control,
      });
      await server.start();
      const token = fs
        .readFileSync(path.join(dir, "app-state", "automation", "capability-token"), "utf8")
        .trim();
      client = await AutomationClient.connect({ stateDir: path.join(dir, "app-state") });
      const status = await client.getStatus();
      assert.equal(status.profile, "e2e");
      assert.equal(status.runtime.state, "ready");
      assert.equal(status.runtime.contractVersion, "2.0.0");
      assert.ok(status.runtime.sidecarPid !== null && status.runtime.sidecarPid > 0);
      assert.equal(client.methods.includes("startTask"), true);
      assert.equal(client.methods.includes("armNamedFault"), true);

      await client.waitForEvent({
        afterSeq: -1,
        timeoutMs: 10_000,
        predicate: event => event.type === "runtime.started",
      });

      const target = path.join(backend.projectRoot, "review-target.txt");
      fs.writeFileSync(target, "alpha\nbeta\n", "utf8");
      const headBefore = (await client.getStatus()).task?.lastSeq ?? -1;

      const started = await client.startTask({
        message: "Update review-target.txt from its current content",
        objective: "automation real sidecar flow",
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      const runId =
        started.runId ??
        (typeof started.result?.["runId"] === "string" ? started.result["runId"] : null);
      assert.ok(runId !== null && runId.length > 0);

      const proposal = await client.waitForEvent({
        afterSeq: headBefore,
        timeoutMs: 30_000,
        predicate: event =>
          event.type === "tool.proposed" &&
          event.runId === runId &&
          event.payload["toolName"] === "write",
      });
      const toolCallId = proposal.payload["toolCallId"];
      const proposalHash = proposal.payload["proposalHash"];
      assert.equal(typeof toolCallId, "string");
      assert.equal(typeof proposalHash, "string");
      assert.equal(proposal.payload["providerToolCallId"], "e2e-write-1");
      assert.equal(proposal.payload["argumentsOmitted"], true);
      assert.equal("arguments" in proposal.payload, false);
      assert.equal(fs.readFileSync(target, "utf8"), "alpha\nbeta\n");

      const decided = await client.decideTool({
        toolCallId: toolCallId as string,
        proposalHash: proposalHash as string,
        decision: "approve",
      });
      assert.equal(decided.ok, true, JSON.stringify(decided));
      assert.equal(fs.readFileSync(target, "utf8"), "alpha\nbeta\n", "decide alone must not mutate");
      const afterDecide = await client.listEvents(-1);
      const approvedRows = afterDecide.events.filter(
        event =>
          event.type === "tool.approved" && event.payload["toolCallId"] === toolCallId,
      );
      assert.equal(approvedRows.length, 1);
      assert.equal(
        afterDecide.events.some(
          event => event.type === "tool.started" && event.payload["toolCallId"] === toolCallId,
        ),
        false,
        "execute has not run yet",
      );

      const preExecuteSeq = (await client.getStatus()).task?.lastSeq ?? -1;
      const executed = await client.executeTool({
        toolCallId: toolCallId as string,
        proposalHash: proposalHash as string,
      });
      assert.equal(executed.ok, true, JSON.stringify(executed));
      await client.waitForEvent({
        afterSeq: preExecuteSeq,
        timeoutMs: 30_000,
        predicate: event => event.type === "run.completed" && event.runId === runId,
      });
      assert.equal(fs.readFileSync(target, "utf8"), "alpha\nBETA\ngamma\n");

      const run = await client.getRun(runId);
      assert.equal(run.run.phase, "completed");
      assert.ok(run.providerTurns.length >= 3, "three deterministic provider turns completed");
      assert.equal(run.errors.length, 0);
      assert.ok(run.tools.some(tool => tool.toolCallId === toolCallId && tool.toolName === "write"));
      assert.equal(JSON.stringify(run).includes(token), false);
      assert.equal(JSON.stringify(run).includes("alpha\nbeta"), false);
      assert.equal(JSON.stringify(run).includes("Updated the review target."), false);
      for (const event of run.events) {
        if (event.type === "provider.message_completed") {
          assert.equal("text" in event.payload, false);
          assert.equal(event.payload["textOmitted"], true);
        }
        if (event.type === "user.message") {
          assert.equal("text" in event.payload, false);
        }
      }

      const listed = await client.listEvents(-1);
      const serialized = JSON.stringify(listed);
      assert.equal(serialized.includes(token), false);
      assert.equal(serialized.includes("alpha\nbeta"), false);
      assert.equal(serialized.includes("Updated the review target."), false);
      assert.equal(serialized.includes("Reading review-target.txt"), false);

      // Durable authority: real Canon rows written by the sidecar match the
      // automation projection in seq/eventId/type order.
      const canonFile = path.join(backend.canonDir, `${backend.branchId}.branch`);
      assert.equal(fs.existsSync(canonFile), true, "the sidecar wrote the Canon branch file");
      const stored = readStoredCanonRows(canonFile);
      assert.equal(stored.unparsedLines, 0);
      assert.equal(stored.rows.length, listed.count);
      for (let index = 0; index < stored.rows.length; index += 1) {
        const row = stored.rows[index];
        const event = listed.events[index];
        assert.ok(row !== undefined && event !== undefined);
        assert.equal(row.seq, index, "Canon seq is contiguous from 0");
        assert.equal(event.seq, row.seq);
        assert.equal(event.eventId, row.eventId);
        assert.equal(event.type, row.type);
      }
      assert.equal(
        stored.rows.filter(row => row.type === "run.completed" && row.runId === runId).length,
        1,
      );
      assert.equal(fs.readFileSync(canonFile, "utf8").includes(token), false);

      const errors = await client.getRecentErrors();
      assert.equal(errors.errors.length, 0);
      assert.equal(errors.runtime.state, "ready");

      // A second execute is refused with a stable sanitized error outcome.
      const again = await client.executeTool({
        toolCallId: toolCallId as string,
        proposalHash: proposalHash as string,
      });
      assert.equal(again.ok, false);
      assert.ok(
        again.error?.code === "TOOL_ALREADY_FINISHED" || again.error?.code === "RUN_TERMINAL",
        `unexpected second execute error ${again.error?.code ?? "none"}`,
      );
      assert.equal(JSON.stringify(again).includes(token), false);

      // A read-only client is still limited to diagnostics against the same
      // server? The E2E profile server exposes control by design; the
      // read-only profile enforcement is covered by protocol + packaged tests.
      await assert.rejects(
        client.getRun("missing-run"),
        (error: unknown) =>
          error instanceof AutomationClientError && error.code === "RUN_NOT_FOUND",
      );
    } finally {
      client?.close();
      await server?.stop().catch(() => undefined);
      await backend?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
