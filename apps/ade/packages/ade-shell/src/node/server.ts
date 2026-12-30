/**
 * Theia backend service. Owns the one runtime host, one project store and one
 * set of per-connection sessions.
 *
 * The backend — not the renderer and not the Electron main process — owns the
 * runtime sidecar lifetime. A backend restart creates a new sole writer; the
 * renderer reconnects and resubscribes through `subscribe(afterSeq)`.
 */
import { injectable } from "inversify";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { backendGlobal } from "@theia/core/lib/node/backend-global";
import type { BackendApplicationContribution } from "@theia/core/lib/node/backend-application";
import type {
  AdeBackendService,
  AdeFrontendClient,
  BackendInfo,
  Backlog,
  CommandOutcome,
  E2eInfo,
  E2eRuntimeInfo,
  ProjectInfo,
  ProviderSettingsInput,
  ProviderSettingsResult,
  ProviderSettingsView,
  ProviderTestResult,
  ReviewDocument,
  RuntimeConnectionInfo,
  ShellState,
} from "../common/rpc";
import type {
  CreateTaskInput,
  MergeOutcome,
  MergeReadiness,
  MergeTaskInput,
  MultiTaskShellState,
  RemoveTaskInput,
  TaskLimits,
  TaskNotification,
  TaskSummaryView as ShellTaskSummaryView,
  TaskUnreadState,
  TerminalOpenResult,
  ToolDecisionInput,
} from "../common/tasks";
import type { EventType, VioletteError, StreamFrame } from "../common/contracts";
import type {
  CommandOutputReadResult,
  CommandOutputRequest,
  CommandProposalReadResult,
  CommandProposalRequest,
  ProposeCommandInput,
} from "../common/command-view-model";
import type { TaskSnapshot } from "../common/view-model";
import { ProjectStore } from "./project-store";
import { ProviderSettingsService } from "./provider/provider-service";
import {
  AdeRuntimeHost,
  defaultStateDir,
  emptyConnection,
  type RuntimeHostInfo,
} from "./runtime/host";
import { CommandProposalReaderImpl, requestHasCallerTaskId } from "./command-proposal-reader";
import { CommandOutputReaderImpl } from "./command-output-reader";
import {
  ReviewService,
  RuntimeHostReviewSource,
  FilesystemReviewSource,
  type MutationPayloadLookup,
} from "./review-service";
import { E2eControl } from "./e2e/control";
import {
  TaskSupervisor,
  finishAdmittedToolDecision,
  isTaskHostError,
  type AdmittedToolDecision,
  type AdmittedToolExecution,
  type TaskHostErrorCode,
  type TaskNotification as HostTaskNotification,
  type TaskSummaryView as HostTaskSummaryView,
} from "./tasks";

export interface AdeConnectionSession
  extends Omit<
    AdeBackendService,
    | "getState"
    | "startRun"
    | "cancelRun"
    | "decideTool"
    | "executeTool"
    | "reconcileTool"
    | "getReview"
  > {
  getState(routeTaskId?: string): Promise<ShellState | MultiTaskShellState>;
  startRun(
    targetOrObjective: string,
    objectiveOrMessage: string,
    message?: string,
  ): Promise<CommandOutcome>;
  cancelRun(
    reasonOrTaskId: string | null,
    reason?: string | null,
  ): Promise<CommandOutcome>;
  decideTool(
    inputOrToolCallId: ToolDecisionInput | string,
    proposalHash?: string,
    decision?: "approve" | "deny",
    reason?: string | null,
  ): Promise<CommandOutcome>;
  executeTool(
    toolCallIdOrTaskId: string,
    proposalHashOrToolCallId?: string,
    proposalHash?: string,
  ): Promise<CommandOutcome>;
  reconcileTool(
    taskIdOrToolCallId: string,
    inputOrResolution:
      | {
          toolCallId: string;
          resolution: "applied" | "not_applied";
          decisionId: string;
          note: string | null;
        }
      | "applied"
      | "not_applied",
    decisionId?: string,
    note?: string | null,
  ): Promise<CommandOutcome>;
  getReview(toolCallIdOrTaskId: string, toolCallId?: string): Promise<ReviewDocument>;
  wantsTask(taskId: string | null): boolean;
  wantsTaskEvent(taskId: string): boolean;
  close(): void;
}

@injectable()
export class AdeBackendServer implements BackendApplicationContribution {
  readonly backendBootId = randomUUID();
  readonly startedAt = Date.now();
  readonly projectStore: ProjectStore;
  readonly providerSettings: ProviderSettingsService;
  protected readonly sessions = new Set<ConnectionSession>();
  /** Automation diagnostics observers: durable events only, never command/seq writers. */
  protected readonly eventObservers = new Set<
    (event: import("../common/contracts").EventEnvelope) => void
  >();
  protected readonly reviewService: ReviewService;
  protected e2e: E2eControl | null = null;
  protected host: AdeRuntimeHost | null = null;
  /** Per-open-project multi-task supervisor; null in legacy fallback mode. */
  protected supervisor: TaskSupervisor | null = null;
  protected supervisorOff: (() => void) | null = null;
  protected hostStarting: Promise<void> | null = null;
  protected lastSelectedTaskId: string | null = null;
  protected activeFocusedSession: ConnectionSession | null = null;
  protected initialStartup: Promise<void> = Promise.resolve();
  /**
   * One serialized lifecycle queue. Project switch, close, restart, reconnect
   * and command admission all pass through it so two sidecar writers can never
   * be spawned for one backend.
   */
  protected lifecycleChain: Promise<void> = Promise.resolve();

  constructor() {
    this.projectStore = new ProjectStore();
    this.providerSettings = new ProviderSettingsService();
    const project = this.projectStore.restoreLast();
    this.e2e = E2eControl.create({
      project: () => this.project,
      host: () => this.host,
      taskRuntimeInfo: () => this.currentTaskRuntimeInfo(),
      openProject: async root => {
        const opened = this.projectStore.open(root);
        await this.startHostUnlocked(opened);
        this.notifyStateChanged();
      },
    });
    if (project !== null) {
      this.initialStartup = this.serialize(() => this.startHostUnlocked(project)).catch(error => {
        logBackend(`[violette-ade] startup-failed ${describe(error)}`);
      });
    } else if (this.e2e !== null && this.e2e.enabled) {
      // A packaged E2E run starts with an empty userData; open the designated
      // E2E project so the real sidecar is live before the surface is used.
      this.initialStartup = this.serialize(() => this.e2e!.ensureProject()).catch(error => {
        logBackend(`[violette-ade] e2e-project-failed ${describe(error)}`);
      });
    }
    const mutationLookup: MutationPayloadLookup = toolCallId =>
      this.lookupMutationRecord(toolCallId);
    this.reviewService = new ReviewService({
      sources: [
        new RuntimeHostReviewSource(mutationLookup),
        new FilesystemReviewSource(),
      ],
    });
    logBackend(`[violette-ade] backend-ready pid=${process.pid} project=${project?.root ?? "none"}`);
    const address = backendGlobal.serverAddress;
    if (address) {
      void address
        .then(value => logBackend(`[violette-ade] backend-address port=${value?.port ?? "unknown"}`))
        .catch(() => undefined);
    }
  }

  createSession(client: AdeFrontendClient): AdeConnectionSession {
    const session = new ConnectionSession(this, client);
    this.sessions.add(session);
    logBackend(`[violette-ade] session-open sessions=${this.sessions.size}`);
    try {
      const closeEvent = (client as AdeFrontendClient & {
        onDidCloseConnection?: (listener: () => void) => { dispose(): void };
      }).onDidCloseConnection;
      const disposable = closeEvent?.(() => this.removeSession(session));
      if (disposable) session.setCloseDisposable(disposable);
    } catch {
      // The channel may not expose the close event; RPC calls still fail.
    }
    return session;
  }

  removeSession(session: ConnectionSession): void {
    this.sessions.delete(session);
    if (this.activeFocusedSession === session) this.activeFocusedSession = null;
    session.close();
    logBackend(`[violette-ade] session-close sessions=${this.sessions.size}`);
  }

  get project(): ProjectInfo | null {
    return this.host?.project ?? this.projectStore.project;
  }

  get connection(): RuntimeConnectionInfo {
    if (this.host !== null) return this.host.connectionInfo;
    const supervisor = this.supervisor;
    if (supervisor !== null) {
      const taskId = this.currentFocusedTaskId() ?? supervisor.selectedTaskId;
      if (taskId !== null) {
        const runtime = supervisor.peekRuntime(taskId);
        if (runtime.slot === "live" || runtime.connection.status !== "not-started") {
          return cloneConnection(runtime.connection);
        }
      }
    }
    return emptyConnection();
  }

  /**
   * The per-project multi-task supervisor when the opened project is a Git
   * repository. `AdeAutomationService` auto-detects this and switches from
   * the legacy single-task backend to Automation API 1.1.
   */
  getTaskSupervisor(): TaskSupervisor | null {
    return this.supervisor;
  }

  /** Property alias for duck-typed supervisor detection. */
  get taskSupervisor(): TaskSupervisor | null {
    return this.supervisor;
  }

  /** Resolves once the initial project restore has settled. */
  async whenReady(): Promise<void> {
    await this.initialStartup;
  }

  async getState(routeTaskId?: string): Promise<ShellState | MultiTaskShellState> {
    return this.serialize(async () => {
      if (this.supervisor !== null) return this.buildMultiTaskState(null);
      await this.ensureHostUnlocked();
      return this.shellState(routeTaskId);
    });
  }

  async getStateForSession(
    session: ConnectionSession,
    routeTaskId?: string,
  ): Promise<ShellState | MultiTaskShellState> {
    return this.serialize(async () => {
      if (this.supervisor !== null) return this.buildMultiTaskState(session);
      await this.ensureHostUnlocked();
      return this.shellState(routeTaskId);
    });
  }

  async openProject(root: string): Promise<ShellState> {
    return this.serialize(async () => {
      const project = this.projectStore.open(root);
      for (const session of this.sessions) {
        session.clearTaskRoute();
        session.clearMultiTaskState();
      }
      this.activeFocusedSession = null;
      this.lastSelectedTaskId = null;
      await this.stopHostUnlocked();
      await this.startHostUnlocked(project);
      this.notifyStateChanged();
      return this.shellState();
    });
  }

  async closeProject(): Promise<ShellState> {
    return this.serialize(async () => {
      for (const session of this.sessions) {
        session.clearTaskRoute();
        session.clearMultiTaskState();
      }
      this.activeFocusedSession = null;
      this.lastSelectedTaskId = null;
      await this.stopHostUnlocked();
      this.projectStore.close();
      this.notifyStateChanged();
      return this.shellState();
    });
  }

  async subscribe(taskId: string, afterSeq: number): Promise<Backlog> {
    return this.serialize(async () => {
      const project = this.project;
      if (project === null) {
        throw {
          code: "INVALID_PARAMS",
          message: "No project is open.",
          retryable: false,
        } satisfies VioletteError;
      }
      if (taskId !== project.taskId) {
        throw {
          code: "INVALID_PARAMS",
          message: `This project owns one task '${project.taskId}', not '${taskId}'.`,
          retryable: false,
        } satisfies VioletteError;
      }
      await this.ensureHostUnlocked();
      return this.backlog(afterSeq);
    });
  }

  async startRun(objective: string, message: string): Promise<CommandOutcome> {
    if (message.trim().length === 0) {
      return localError("INVALID_PARAMS", "The user message is empty.");
    }
    return this.serialize(async () => {
      const host = await this.ensureHostUnlocked();
      if (host === null) return localError("INTERNAL_ERROR", "No runtime host is available.");
      // `objective` is metadata with a 4096-code-point schema cap. The user
      // message is never truncated; only this summary field is bounded.
      const summary = Array.from(objective.length > 0 ? objective : message)
        .slice(0, 4096)
        .join("");
      return host.command(
        "command.task.start",
        { objective: summary, message },
        null,
      );
    });
  }

  async cancelRun(reason: string | null): Promise<CommandOutcome> {
    return this.serialize(async () => {
      const host = await this.ensureHostUnlocked();
      if (host === null) return localError("INTERNAL_ERROR", "No runtime host is available.");
      const runId = host.snapshot().currentRunId;
      if (runId === null) {
        return localError("RUN_NOT_FOUND", "There is no run to cancel.");
      }
      return host.command("command.run.cancel", { reason }, runId);
    });
  }

  async decideTool(
    toolCallId: string,
    proposalHash: string,
    decision: "approve" | "deny",
    reason: string | null,
  ): Promise<CommandOutcome> {
    const admitted = await this.serialize(() =>
      this.decideAdmittedUnlocked(toolCallId, proposalHash, decision, reason, true),
    );
    return finishAdmittedToolDecision(admitted);
  }

  async decideToolOnly(
    toolCallId: string,
    proposalHash: string,
    decision: "approve" | "deny",
    reason: string | null,
  ): Promise<CommandOutcome> {
    this.assertE2eEnabled();
    const admitted = await this.serialize(() =>
      this.decideAdmittedUnlocked(toolCallId, proposalHash, decision, reason, false),
    );
    return finishAdmittedToolDecision(admitted);
  }

  /**
   * One durable decision. The UI path also issues exactly one execute for an
   * approval; the E2E path stops at the decision so the separate execute
   * command is exercised explicitly (A6 E2E-05).
   *
   * Admission runs under the serialization queue; an approved execution is
   * returned as an in-flight promise and awaited by the caller outside it, so
   * a long-running command cannot block cancel, listing, or other commands.
   */
  protected async decideAdmittedUnlocked(
    toolCallId: string,
    proposalHash: string,
    decision: "approve" | "deny",
    reason: string | null,
    executeAfterApproval: boolean,
  ): Promise<AdmittedToolDecision> {
    const host = await this.ensureHostUnlocked();
    if (host === null) {
      return {
        decisionOutcome: localError("INTERNAL_ERROR", "No runtime host is available."),
        execution: null,
      };
    }
    const pending = host.snapshot().pendingApprovals.find(item => item.toolCallId === toolCallId);
    if (pending !== undefined && pending.proposalHash !== proposalHash) {
      return {
        decisionOutcome: localError(
          "APPROVAL_MISMATCH",
          "The approval does not match the exact proposal hash. Re-read the proposal.",
        ),
        execution: null,
      };
    }
    const runId = pending?.runId ?? host.snapshot().tools[toolCallId]?.runId ?? null;
    if (runId === null) {
      return {
        decisionOutcome: localError(
          "TOOL_NOT_APPROVED",
          "That proposal is no longer awaiting approval.",
        ),
        execution: null,
      };
    }
    const decisionOutcome = await host.command(
      "command.tool.decide",
      {
        toolCallId,
        proposalHash,
        decision,
        approvalId: null,
        reason,
      },
      runId,
    );
    if (!decisionOutcome.ok) return { decisionOutcome, execution: null };
    if (decision === "deny" || !executeAfterApproval) {
      return { decisionOutcome, execution: null };
    }
    // Approval alone does not touch the filesystem. The host issues the
    // explicit execute command for the same proposal hash; the runtime
    // re-checks admission, hash and base before mutating.
    return {
      decisionOutcome,
      execution: host.command("command.tool.execute", { toolCallId, proposalHash }, runId),
    };
  }

  async executeTool(toolCallId: string, proposalHash: string): Promise<CommandOutcome> {
    this.assertE2eEnabled();
    const admitted = await this.serialize(async (): Promise<AdmittedToolExecution> => {
      const host = await this.ensureHostUnlocked();
      if (host === null) {
        return {
          execution: null,
          admissionError: localError("INTERNAL_ERROR", "No runtime host is available."),
        };
      }
      const runId =
        host.snapshot().tools[toolCallId]?.runId ??
        host.snapshot().pendingApprovals.find(item => item.toolCallId === toolCallId)?.runId ??
        null;
      if (runId === null) {
        return {
          execution: null,
          admissionError: localError("TOOL_NOT_FOUND", `Unknown tool call ${toolCallId}.`),
        };
      }
      return {
        execution: host.command("command.tool.execute", { toolCallId, proposalHash }, runId),
        admissionError: null,
      };
    });
    if (admitted.admissionError !== null) return admitted.admissionError;
    return await (admitted.execution as Promise<CommandOutcome>);
  }

  async proposeWrite(targetPath: string, content: string): Promise<CommandOutcome> {
    this.assertE2eEnabled();
    return this.serialize(async () => {
      const host = await this.ensureHostUnlocked();
      const project = this.project;
      if (host === null || project === null) {
        return localError("INTERNAL_ERROR", "No runtime host is available.");
      }
      const runId = host.snapshot().currentRunId;
      if (runId === null) return localError("RUN_NOT_FOUND", "Start a task before proposing a write.");
      let baseContentHash: string;
      try {
        baseContentHash = this.e2e!.baseContentHash(project.root, targetPath);
      } catch (error) {
        return localError(
          "INVALID_PARAMS",
          error instanceof Error ? error.message : String(error),
        );
      }
      return host.command(
        "command.tool.propose",
        { toolName: "write", arguments: { path: targetPath, content, baseContentHash } },
        runId,
      );
    });
  }

  async reconcileTool(
    toolCallId: string,
    resolution: "applied" | "not_applied",
    decisionId: string,
    note: string | null,
  ): Promise<CommandOutcome> {
    return this.serialize(async () => {
      const host = await this.ensureHostUnlocked();
      if (host === null) return localError("INTERNAL_ERROR", "No runtime host is available.");
      if (decisionId.trim().length === 0) {
        return localError("INVALID_PARAMS", "A non-empty human decisionId is required to reconcile.");
      }
      const unresolved = host
        .snapshot()
        .unresolvedOutcomes.find(item => item.toolCallId === toolCallId);
      if (unresolved === undefined) {
        return localError("TOOL_NOT_FOUND", "That tool call has no unresolved outcome.");
      }
      return host.command(
        "command.tool.reconcile",
        { toolCallId, resolution, decisionId, note },
        unresolved.runId,
      );
    });
  }

  async getE2eInfo(): Promise<E2eInfo> {
    return this.e2e?.info() ?? { enabled: false, build: false, root: null };
  }

  async getRuntimeInfo(): Promise<E2eRuntimeInfo> {
    this.assertE2eEnabled();
    return this.serialize(async () => {
      await this.ensureHostUnlocked();
      return this.e2e!.runtimeInfo(process.pid);
    });
  }

  async canonHead(): Promise<{ seq: number; sha256: string; path: string }> {
    this.assertE2eEnabled();
    return this.serialize(async () => {
      await this.ensureHostUnlocked();
      return this.e2e!.canonHead();
    });
  }

  protected assertE2eEnabled(): void {
    if (this.e2e === null || !this.e2e.enabled) {
      throw {
        code: "INVALID_PARAMS",
        message: "The E2E control surface is disabled in this application build.",
        retryable: false,
      } satisfies VioletteError;
    }
  }

  /**
   * Exact durable payload pair for a write/edit tool call. This is the A4
   * review input; it is never exposed to the renderer.
   */
  protected lookupMutationRecord(toolCallId: string): {
    projectRoot: string;
    blobDir: string;
    started: unknown;
    finished: unknown;
  } | null {
    const host = this.host;
    const project = this.project;
    if (host === null || project === null) return null;
    const blobDir = host.blobDir;
    if (blobDir === null) return null;
    const events = host.snapshot().events;
    let started: unknown = null;
    let finished: unknown = null;
    for (const event of events) {
      if (event.type === "tool.started" && payloadToolCallId(event.payload) === toolCallId) {
        started = event.payload;
      } else if (
        event.type === "tool.finished" &&
        payloadToolCallId(event.payload) === toolCallId
      ) {
        finished = event.payload;
      }
    }
    if (started === null || finished === null) return null;
    return { projectRoot: project.root, blobDir, started, finished };
  }

  async getReview(toolCallId: string): Promise<ReviewDocument> {
    const host = this.host;
    const project = this.project;
    if (host === null || project === null) {
      throw {
        code: "INVALID_PARAMS",
        message: "No project is open.",
        retryable: false,
      } satisfies VioletteError;
    }
    const tool = host.snapshot().tools[toolCallId];
    if (tool === undefined) {
      throw {
        code: "TOOL_NOT_FOUND",
        message: `Unknown toolCallId ${toolCallId}`,
        retryable: false,
      } satisfies VioletteError;
    }
    return this.reviewService.getReview({ projectRoot: project.root, tool });
  }

  // -------------------------------------------------- command presentation

  /**
   * Backend-only command proposal port for the selected task. The task comes
   * from the trusted connection session; a caller-supplied taskId is refused
   * and no other task's blob store is ever searched.
   */
  async getCommandProposalForSession(
    session: ConnectionSession,
    input: CommandProposalRequest,
  ): Promise<CommandProposalReadResult> {
    const invalid = (message: string): CommandProposalReadResult => ({
      ok: false,
      error: { code: "PROPOSAL_NOT_FOUND", message },
    });
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return invalid("A command proposal request is required.");
    }
    if (requestHasCallerTaskId(input)) {
      return {
        ok: false,
        error: {
          code: "PATH_ESCAPE",
          message:
            "A caller-supplied taskId is not accepted; the selected-task session supplies the task.",
        },
      };
    }
    const raw = input as unknown as Record<string, unknown>;
    const toolCallId = raw["toolCallId"];
    const proposalRef = raw["proposalRef"];
    const expectedProposalHash = raw["expectedProposalHash"];
    if (
      typeof toolCallId !== "string" ||
      toolCallId.length === 0 ||
      typeof proposalRef !== "string" ||
      typeof expectedProposalHash !== "string"
    ) {
      return invalid("The command proposal request is incomplete.");
    }
    return this.serialize(async () => {
      try {
        const supervisor = this.supervisor;
        if (supervisor !== null) {
          const sessionTaskId = session.selectedTaskId;
          if (sessionTaskId === null) {
            return invalid("No task is selected in this session.");
          }
          return await supervisor.readCommandProposal(sessionTaskId, {
            toolCallId,
            proposalRef,
            expectedProposalHash,
          });
        }
        const project = this.project;
        const host = this.host;
        if (project === null || host === null) {
          return invalid("No project is open.");
        }
        if (
          (session.selectedTaskId !== null && session.selectedTaskId !== project.taskId) ||
          (session.routeTaskId !== null && session.routeTaskId !== project.taskId)
        ) {
          return invalid("The selected task does not match the open legacy project.");
        }
        const blobDir = host.blobDir;
        if (blobDir === null) return invalid("The task blob store is unavailable.");
        const snapshot = host.snapshot();
        const tool = snapshot.tools[toolCallId];
        if (tool === undefined || tool.toolName !== "command") {
          return invalid("The command proposal for this tool call was not found in the selected task.");
        }
        if (tool.proposalHash !== expectedProposalHash) {
          return {
            ok: false,
            error: {
              code: "PROPOSAL_HASH_MISMATCH",
              message: "The expected proposal hash does not match the task's durable proposal.",
            },
          };
        }
        const reader = new CommandProposalReaderImpl(id =>
          id === project.taskId
            ? { projectId: project.projectId, taskId: project.taskId, blobDir }
            : null,
        );
        return await reader.readCommandProposal({
          sessionTaskId: project.taskId,
          toolCallId,
          proposalRef,
          expectedProposalHash,
        });
      } catch {
        return invalid("The command proposal could not be read safely.");
      }
    });
  }

  /** Backend-only bounded/redacted command output excerpt reader for the selected task. */
  async getCommandOutputForSession(
    session: ConnectionSession,
    input: CommandOutputRequest,
  ): Promise<CommandOutputReadResult> {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return { ok: false, error: { code: "TOOL_NOT_FOUND", message: "A command output request is required." } };
    }
    if (requestHasCallerTaskId(input)) {
      return {
        ok: false,
        error: {
          code: "PATH_ESCAPE",
          message:
            "A caller-supplied taskId is not accepted; the selected-task session supplies the task.",
        },
      };
    }
    const toolCallId = (input as unknown as Record<string, unknown>)["toolCallId"];
    if (typeof toolCallId !== "string" || toolCallId.length === 0) {
      return { ok: false, error: { code: "TOOL_NOT_FOUND", message: "A toolCallId is required." } };
    }
    return this.serialize(async () => {
      try {
        const supervisor = this.supervisor;
        if (supervisor !== null) {
          const sessionTaskId = session.selectedTaskId;
          if (sessionTaskId === null) {
            return {
              ok: false,
              error: { code: "TASK_NOT_FOUND", message: "No task is selected in this session." },
            };
          }
          return await supervisor.readCommandOutput(sessionTaskId, toolCallId);
        }
        const project = this.project;
        const host = this.host;
        if (project === null || host === null) {
          return {
            ok: false,
            error: { code: "TASK_NOT_FOUND", message: "No project is open." },
          };
        }
        if (
          (session.selectedTaskId !== null && session.selectedTaskId !== project.taskId) ||
          (session.routeTaskId !== null && session.routeTaskId !== project.taskId)
        ) {
          return {
            ok: false,
            error: {
              code: "TASK_NOT_FOUND",
              message: "The selected task does not match the open legacy project.",
            },
          };
        }
        const blobDir = host.blobDir;
        if (blobDir === null) {
          return {
            ok: false,
            error: { code: "TASK_NOT_FOUND", message: "The task blob store is unavailable." },
          };
        }
        const tool = host.snapshot().tools[toolCallId];
        if (tool === undefined || tool.toolName !== "command") {
          return {
            ok: false,
            error: {
              code: "TOOL_NOT_FOUND",
              message: "The command tool call was not found in the selected task.",
            },
          };
        }
        const summary = tool.command ?? null;
        if (summary === null) {
          return {
            ok: false,
            error: {
              code: "OUTPUT_NOT_FOUND",
              message: "No command result summary is available for this tool call.",
            },
          };
        }
        const reader = new CommandOutputReaderImpl(id =>
          id === project.taskId ? { blobDir } : null,
        );
        return await reader.readCommandOutput({
          sessionTaskId: project.taskId,
          toolCallId,
          stdout: summary.stdout,
          stderr: summary.stderr,
        });
      } catch {
        return {
          ok: false,
          error: {
            code: "OUTPUT_NOT_FOUND",
            message: "The command output excerpt could not be read safely.",
          },
        };
      }
    });
  }

  /**
   * E2E-only: propose a command through the fixed command tool surface with
   * the normal approval flow. The normal build refuses this surface.
   */
  async proposeCommand(
    input: ProposeCommandInput,
    session: ConnectionSession | null = null,
  ): Promise<CommandOutcome> {
    this.assertE2eEnabled();
    if (
      typeof input !== "object" ||
      input === null ||
      typeof input.command !== "string" ||
      input.command.length === 0
    ) {
      return localError("INVALID_PARAMS", "command must be a non-empty string.");
    }
    return this.serialize(async () => {
      const supervisor = this.supervisor;
      if (supervisor !== null) {
        const taskId =
          typeof input.taskId === "string" && input.taskId.length > 0
            ? input.taskId
            : session?.selectedTaskId ?? null;
        if (taskId === null) {
          return localError("INVALID_PARAMS", "No task is selected for the command proposal.");
        }
        try {
          return await supervisor.proposeCommand(taskId, {
            command: input.command,
            cwd: typeof input.cwd === "string" ? input.cwd : null,
            timeoutMs:
              typeof input.timeoutMs === "number" && Number.isSafeInteger(input.timeoutMs)
                ? input.timeoutMs
                : null,
          });
        } catch (error) {
          return rethrowTaskError(error);
        }
      }
      const host = await this.ensureHostUnlocked();
      if (host === null) return localError("INTERNAL_ERROR", "No runtime host is available.");
      const runId = host.snapshot().currentRunId;
      if (runId === null) {
        return localError("RUN_NOT_FOUND", "Start a task before proposing a command.");
      }
      const args: Record<string, unknown> = { command: input.command };
      if (typeof input.cwd === "string" && input.cwd.length > 0) args.cwd = input.cwd;
      if (typeof input.timeoutMs === "number" && Number.isSafeInteger(input.timeoutMs)) {
        args.timeoutMs = input.timeoutMs;
      }
      return host.command(
        "command.tool.propose",
        {
          toolName: "command",
          arguments: args as unknown as import("../common/contracts").ToolArguments2_1_0,
        },
        runId,
      );
    });
  }

  async getBackendInfo(): Promise<BackendInfo> {
    let port: number | null = null;
    try {
      const address = await backendGlobal.serverAddress;
      port = address?.port ?? null;
    } catch {
      // A browser-only backend may not expose an address here.
    }
    return {
      backendPid: process.pid,
      backendBootId: this.backendBootId,
      startedAt: this.startedAt,
      port,
      appVersion: "0.1.0",
      electronVersion: process.versions.electron ?? null,
      nodeVersion: process.versions.node,
      userDataPath: process.env.VIOLETTE_STATE_DIR ?? "",
    };
  }

  /**
   * Automation read-only/admin snapshot. It is observation only: it never
   * creates a command, appends an event, or allocates a seq.
   */
  automationSnapshot(): {
    project: ProjectInfo | null;
    connection: RuntimeConnectionInfo;
    backend: BackendInfo;
    task: TaskSnapshot | null;
    e2e: E2eInfo;
  } {
    return {
      project: this.project,
      connection: this.connection,
      backend: {
        backendPid: process.pid,
        backendBootId: this.backendBootId,
        startedAt: this.startedAt,
        port: null,
        appVersion: "0.1.0",
        electronVersion: process.versions.electron ?? null,
        nodeVersion: process.versions.node,
        userDataPath: process.env.VIOLETTE_STATE_DIR ?? "",
      },
      task: this.host?.snapshot() ?? null,
      e2e: this.e2e?.info() ?? { enabled: false, build: false, root: null },
    };
  }

  /** Observe newly committed durable events for automation subscriptions. */
  onDurableEvent(listener: (event: import("../common/contracts").EventEnvelope) => void): () => void {
    this.eventObservers.add(listener);
    return () => {
      this.eventObservers.delete(listener);
    };
  }

  async restartRuntime(): Promise<ShellState> {
    return this.serialize(async () => {
      await this.stopHostUnlocked();
      const project = this.projectStore.project;
      if (project !== null) await this.startHostUnlocked(project);
      this.notifyStateChanged();
      return this.shellState();
    });
  }

  async getProviderSettings(): Promise<ProviderSettingsView> {
    return this.providerSettings.getSettings();
  }

  async saveProviderSettings(input: ProviderSettingsInput): Promise<ProviderSettingsResult> {
    return this.serialize(async () => {
      if (await this.hasActiveRunUnlocked()) {
        return {
          ok: false,
          settings: await this.providerSettings.getSettings(),
          error: {
            code: "RUN_ALREADY_ACTIVE",
            message: "Provider settings cannot change while a run is active.",
            retryable: false,
          },
        };
      }
      const result = await this.providerSettings.saveSettings(input);
      if (result.ok) {
        const project = this.projectStore.project;
        if (project !== undefined && project !== null) {
          await this.stopHostUnlocked();
          await this.startHostUnlocked(project);
        }
        this.notifyStateChanged();
      }
      return result;
    });
  }

  async deleteProviderSettings(): Promise<ProviderSettingsResult> {
    return this.serialize(async () => {
      if (await this.hasActiveRunUnlocked()) {
        return {
          ok: false,
          settings: await this.providerSettings.getSettings(),
          error: {
            code: "RUN_ALREADY_ACTIVE",
            message: "Provider settings cannot change while a run is active.",
            retryable: false,
          },
        };
      }
      const result = await this.providerSettings.deleteSettings();
      const project = this.projectStore.project;
      if (result.ok && project !== undefined && project !== null) {
        await this.stopHostUnlocked();
        await this.startHostUnlocked(project);
      }
      this.notifyStateChanged();
      return result;
    });
  }

  async testProviderConnection(): Promise<ProviderTestResult> {
    return this.providerSettings.testConnection();
  }

  async getTestInfo(): Promise<Record<string, unknown>> {
    if (process.env.VIOLETTE_TEST_HOOKS !== "1") {
      throw {
        code: "INVALID_PARAMS",
        message: "Test hooks are disabled.",
        retryable: false,
      } satisfies VioletteError;
    }
    return {
      backendPid: process.pid,
      backendBootId: this.backendBootId,
      project: this.project,
      connection: this.connection,
      snapshot: this.host?.snapshot() ?? null,
      sessions: this.sessions.size,
      sidecarPid: this.connection.pid,
    };
  }

  // ------------------------------------------------------------ multi-task

  protected requireSupervisor(): TaskSupervisor {
    const supervisor = this.supervisor;
    if (supervisor === null) {
      throw {
        code: "TASK_NOT_FOUND",
        message: "No multi-task project is open.",
        retryable: false,
      };
    }
    return supervisor;
  }

  protected backendInfo(): BackendInfo {
    return {
      backendPid: process.pid,
      backendBootId: this.backendBootId,
      startedAt: this.startedAt,
      port: null,
      appVersion: "0.1.0",
      electronVersion: process.versions.electron ?? null,
      nodeVersion: process.versions.node,
      userDataPath: process.env.VIOLETTE_STATE_DIR ?? "",
    };
  }

  protected mapTaskSummary(summary: HostTaskSummaryView): ShellTaskSummaryView {
    return {
      record: { ...summary.record },
      runtime: {
        slot: summary.runtime.slot,
        sidecarPid: summary.runtime.sidecarPid,
        connection: cloneConnection(summary.runtime.connection),
      },
      conditions: [...summary.conditions],
      counts: { ...summary.counts },
      metrics: {
        disk: { ...summary.metrics.disk },
        canonSizeBytes: summary.metrics.canonSizeBytes,
        canonWarning: summary.metrics.canonWarning,
        diskWarning: summary.metrics.diskWarning,
      },
      unread: { ...summary.unread },
      merge: { ...summary.merge },
    };
  }

  protected async buildMultiTaskState(
    session: ConnectionSession | null,
  ): Promise<MultiTaskShellState> {
    const supervisor = this.requireSupervisor();
    const summaries = await supervisor.listTaskSummaries();
    const tasks = summaries.map(summary => this.mapTaskSummary(summary));
    let selectedTaskId =
      session !== null ? session.selectedTaskId : this.lastSelectedTaskId;
    if (selectedTaskId !== null && supervisor.peekTask(selectedTaskId) === null) {
      selectedTaskId = null;
      if (session !== null) session.selectedTaskId = null;
    }
    let selectedSnapshot: TaskSnapshot | null = null;
    let connection = emptyConnection();
    if (selectedTaskId !== null) {
      const summary = summaries.find(item => item.record.taskId === selectedTaskId);
      if (summary !== undefined) connection = cloneConnection(summary.runtime.connection);
      const snapshot = supervisor.getTaskSnapshot(selectedTaskId);
      selectedSnapshot =
        snapshot !== null && snapshot.taskId === selectedTaskId ? snapshot : null;
    }
    const baseHead = await supervisor.worktreeManager
      .resolveBaseBranchHead(supervisor.projectRecord.root, supervisor.projectRecord.baseBranch)
      .catch(() => null);
    const project: MultiTaskShellState["project"] = {
      ...supervisor.projectRecord,
      baseHead,
    };
    return {
      project,
      selectedTaskId,
      tasks,
      selectedSnapshot,
      connection,
      backend: this.backendInfo(),
      limits: { ...supervisor.limits },
      baseHead,
    };
  }

  protected currentFocusedTaskId(): string | null {
    if (this.activeFocusedSession !== null && this.activeFocusedSession.windowFocused) {
      return this.activeFocusedSession.selectedTaskId;
    }
    return this.lastSelectedTaskId;
  }

  /**
   * E2E-only diagnostic: the focused task's live runtime host info when the
   * project runs in multi-task mode (the legacy single-task host is null
   * there). Read-only; never activates or starts a task host.
   */
  protected currentTaskRuntimeInfo(): RuntimeHostInfo | null {
    const supervisor = this.supervisor;
    if (supervisor === null) return null;
    const taskId = supervisor.getFocusedTaskId();
    if (taskId === null) return null;
    return supervisor.peekRuntimeInfo(taskId);
  }

  protected isWindowFocused(): boolean {
    return (
      this.activeFocusedSession !== null && this.activeFocusedSession.windowFocused === true
    );
  }

  notifyWindowFocus(session: ConnectionSession, focused: boolean): void {
    const next = focused === true;
    if (session.windowFocused === next) return;
    session.windowFocused = next;
    if (next) {
      this.activeFocusedSession = session;
      if (session.selectedTaskId !== null) {
        this.lastSelectedTaskId = session.selectedTaskId;
        if (this.supervisor !== null) this.supervisor.selectedTaskId = session.selectedTaskId;
      }
    } else if (this.activeFocusedSession === session) {
      this.activeFocusedSession = null;
    }
  }

  protected recordSelection(session: ConnectionSession, taskId: string): void {
    this.lastSelectedTaskId = taskId;
    if (this.supervisor !== null) this.supervisor.selectedTaskId = taskId;
    if (session.windowFocused) this.activeFocusedSession = session;
  }

  protected broadcastTaskEvent(
    taskId: string,
    event: import("../common/contracts").EventEnvelope,
  ): void {
    for (const session of [...this.sessions]) {
      if (!session.wantsTaskEvent(taskId)) continue;
      try {
        session.deliverTaskEvent(taskId, event);
      } catch {
        this.removeSession(session);
      }
    }
  }

  /**
   * Ephemeral per-task stream frames (`provider.delta`, `tool.progress`) go
   * only to sessions subscribed to or displaying that task. They are never
   * durable and never allocated a seq.
   */
  protected broadcastTaskStream(taskId: string, frame: StreamFrame): void {
    for (const session of [...this.sessions]) {
      if (!session.wantsTaskEvent(taskId)) continue;
      try {
        session.deliverStream(frame);
      } catch {
        this.removeSession(session);
      }
    }
  }

  protected broadcastTaskNotification(notification: HostTaskNotification): void {
    for (const session of [...this.sessions]) {
      try {
        session.deliverTaskNotification(notification);
      } catch {
        this.removeSession(session);
      }
    }
  }

  async multiListTasks(): Promise<ShellTaskSummaryView[]> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        const summaries = await supervisor.listTaskSummaries();
        return summaries.map(summary => this.mapTaskSummary(summary));
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiCreateTask(input: CreateTaskInput): Promise<ShellTaskSummaryView> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        const view = await supervisor.createTask({
          title: typeof input?.title === "string" ? input.title : String(input?.title ?? ""),
        });
        const summary = await supervisor.getTaskSummary(view.record.taskId);
        if (summary === null) {
          throw {
            code: "TASK_NOT_FOUND",
            message: `task '${view.record.taskId}' was not found`,
            retryable: false,
          };
        }
        this.notifyStateChanged();
        return this.mapTaskSummary(summary);
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiSelectTask(
    session: ConnectionSession,
    taskId: string,
  ): Promise<MultiTaskShellState> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        const record = supervisor.peekTask(taskId);
        if (record === null) {
          throw {
            code: "TASK_NOT_FOUND",
            message: `task '${taskId}' was not found`,
            retryable: false,
          };
        }
        if (record.state === "active") {
          await supervisor.activate(taskId, "focus");
        }
        session.selectedTaskId = taskId;
        this.recordSelection(session, taskId);
        return await this.buildMultiTaskState(session);
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiArchiveTask(taskId: string): Promise<ShellTaskSummaryView> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        const view = await supervisor.archiveTask(taskId);
        const summary = await supervisor.getTaskSummary(view.record.taskId);
        if (summary === null) {
          throw {
            code: "TASK_NOT_FOUND",
            message: `task '${view.record.taskId}' was not found`,
            retryable: false,
          };
        }
        this.notifyStateChanged();
        return this.mapTaskSummary(summary);
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiUnarchiveTask(taskId: string): Promise<ShellTaskSummaryView> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        const view = await supervisor.unarchiveTask(taskId);
        const summary = await supervisor.getTaskSummary(view.record.taskId);
        if (summary === null) {
          throw {
            code: "TASK_NOT_FOUND",
            message: `task '${view.record.taskId}' was not found`,
            retryable: false,
          };
        }
        this.notifyStateChanged();
        return this.mapTaskSummary(summary);
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiRemoveTask(input: RemoveTaskInput): Promise<void> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        await supervisor.removeTask(input);
        this.notifyStateChanged();
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiSubscribeTask(
    session: ConnectionSession,
    taskId: string,
    afterSeq: number,
  ): Promise<Backlog> {
    return this.serialize(async () => {
      const supervisor = this.supervisor;
      if (supervisor === null) {
        throw {
          code: "TASK_NOT_FOUND",
          message: "No multi-task project is open.",
          retryable: false,
        };
      }
      const record = supervisor.peekTask(taskId);
      if (record === null) {
        throw {
          code: "TASK_NOT_FOUND",
          message: `task '${taskId}' was not found`,
          retryable: false,
        };
      }
      session.subscribedTaskIds.add(taskId);
      const safeAfter = Number.isFinite(afterSeq) ? Math.trunc(afterSeq) : -1;
      const snapshot = supervisor.getTaskSnapshot(taskId);
      if (snapshot === null) {
        return {
          taskId,
          fromSeq: safeAfter,
          events: [],
          task: emptySnapshot(supervisor.projectId, taskId),
        };
      }
      return {
        taskId,
        fromSeq: safeAfter,
        events: snapshot.events.filter(
          event => event.seq > safeAfter && (event.taskId === null || event.taskId === taskId),
        ),
        task: snapshot,
      };
    });
  }

  async multiStartRun(
    taskId: string,
    objective: string,
    message: string,
  ): Promise<CommandOutcome> {
    return this.serialize(async () => {
      try {
        if (typeof message !== "string" || message.trim().length === 0) {
          return localError("INVALID_PARAMS", "The user message is empty.");
        }
        const supervisor = this.requireSupervisor();
        return await supervisor.startRun(taskId, objective, message);
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiCancelRun(taskId: string, reason: string | null): Promise<CommandOutcome> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        return await supervisor.cancelRun(taskId, reason);
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiDecideTool(input: ToolDecisionInput): Promise<CommandOutcome> {
    const admitted = await this.serialize(async (): Promise<AdmittedToolDecision> => {
      try {
        if (typeof input !== "object" || input === null || typeof input.taskId !== "string") {
          return {
            decisionOutcome: localError(
              "INVALID_PARAMS",
              "A task id is required for the decision.",
            ),
            execution: null,
          };
        }
        const supervisor = this.requireSupervisor();
        return await supervisor.decideToolAdmitted(input.taskId, {
          taskId: input.taskId,
          toolCallId: input.toolCallId,
          proposalHash: input.proposalHash,
          baseContentHash: input.baseContentHash ?? null,
          decision: input.decision,
          reason: input.reason ?? null,
        });
      } catch (error) {
        return { decisionOutcome: rethrowTaskError(error), execution: null };
      }
    });
    return finishAdmittedToolDecision(admitted);
  }

  async multiExecuteTool(
    taskId: string,
    toolCallId: string,
    proposalHash: string,
  ): Promise<CommandOutcome> {
    this.assertE2eEnabled();
    const admitted = await this.serialize(async (): Promise<AdmittedToolExecution> => {
      try {
        const supervisor = this.requireSupervisor();
        return await supervisor.executeToolAdmitted(taskId, toolCallId, proposalHash);
      } catch (error) {
        return { execution: null, admissionError: rethrowTaskError(error) };
      }
    });
    if (admitted.admissionError !== null) return admitted.admissionError;
    return await (admitted.execution as Promise<CommandOutcome>);
  }

  async multiReconcileTool(
    taskId: string,
    input: {
      toolCallId: string;
      resolution: "applied" | "not_applied";
      decisionId: string;
      note: string | null;
    },
  ): Promise<CommandOutcome> {
    return this.serialize(async () => {
      try {
        if (typeof input !== "object" || input === null) {
          return localError("INVALID_PARAMS", "A reconciliation input is required.");
        }
        const supervisor = this.requireSupervisor();
        return await supervisor.reconcileTool(taskId, {
          toolCallId: input.toolCallId,
          resolution: input.resolution,
          decisionId: input.decisionId,
          note: input.note ?? null,
        });
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiGetReview(taskId: string, toolCallId: string): Promise<ReviewDocument> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        return await supervisor.getReview(taskId, toolCallId);
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiMarkTaskViewed(
    taskId: string,
    throughSeq: number,
  ): Promise<TaskUnreadState> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        const seq = Number.isFinite(throughSeq) ? Math.trunc(throughSeq) : -1;
        const unread = await supervisor.markTaskViewed(taskId, seq);
        this.notifyStateChanged();
        return unread;
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiMergeTask(input: MergeTaskInput): Promise<MergeOutcome> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        const outcome = await supervisor.mergeTask(input);
        this.notifyStateChanged();
        return outcome;
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiMergeReadiness(taskId: string): Promise<MergeReadiness> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        return await supervisor.mergeReadiness(taskId);
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiOpenTerminalInWorktree(taskId: string): Promise<TerminalOpenResult> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        return await supervisor.openTerminalInWorktree(taskId);
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiPauseTask(taskId: string): Promise<ShellTaskSummaryView> {
    return this.serialize(async () => {
      try {
        const supervisor = this.requireSupervisor();
        const view = await supervisor.pauseTask(taskId);
        const summary = await supervisor.getTaskSummary(view.record.taskId);
        if (summary === null) {
          throw {
            code: "TASK_NOT_FOUND",
            message: `task '${view.record.taskId}' was not found`,
            retryable: false,
          };
        }
        this.notifyStateChanged();
        return this.mapTaskSummary(summary);
      } catch (error) {
        return rethrowTaskError(error);
      }
    });
  }

  async multiGetLimits(): Promise<TaskLimits> {
    try {
      const supervisor = this.supervisor;
      if (supervisor === null) {
        throw {
          code: "TASK_NOT_FOUND",
          message: "No multi-task project is open.",
          retryable: false,
        };
      }
      return { ...supervisor.limits };
    } catch (error) {
      return rethrowTaskError(error);
    }
  }

  protected async ensureHostUnlocked(): Promise<AdeRuntimeHost | null> {
    if (this.supervisor !== null) return null;
    if (this.host !== null) {
      if (this.host.connectionInfo.status === "ready") return this.host;
      if (this.hostStarting !== null) {
        await this.hostStarting.catch(() => undefined);
      }
      return this.host;
    }
    const project = this.projectStore.project;
    if (project === null) return null;
    await this.startHostUnlocked(project);
    if (this.supervisor !== null) return null;
    return this.host;
  }

  protected async startHostUnlocked(project: ProjectInfo): Promise<void> {
    if (this.hostStarting !== null) await this.hostStarting.catch(() => undefined);
    await this.stopHostUnlocked();
    const provider =
      this.e2e?.providerConfig() ?? (await this.providerSettings.getRuntimeProviderConfig());
    this.hostStarting = this.startRuntimeForProjectUnlocked(project, provider)
      .catch(error => {
        logBackend(`[violette-ade] runtime-start-failed ${describe(error)}`);
      })
      .finally(() => {
        this.hostStarting = null;
      });
    await this.hostStarting;
    logBackend(
      `[violette-ade] runtime-start status=${this.connection.status} mode=${this.supervisor !== null ? "multi-task" : "legacy"}` +
        (this.connection.lastError === null ? "" : ` error=${this.connection.lastError}`),
    );
    this.notifyStateChanged();
  }

  /**
   * One `TaskSupervisor` per opened project when the project is a Git
   * repository. `restore()` completes before the serialized lifecycle chain
   * admits commands. A non-Git project keeps the legacy single-task runtime
   * host and shell state, so the previous single-task console remains the
   * fallback for backends without a tasks shape.
   */
  protected async startRuntimeForProjectUnlocked(
    project: ProjectInfo,
    provider: import("./runtime/client-sdk-adapter").RuntimeProviderConfig | null,
  ): Promise<void> {
    if (isGitProjectRoot(project.root)) {
      try {
        const supervisor = await TaskSupervisor.create({
          stateDir: defaultStateDir(),
          projectId: project.projectId,
          projectRoot: project.root,
          provider,
          // The UI shell opens the existing Theia terminal at the validated
          // worktreePath once the host reports `opened`; the backend never
          // launches an OS terminal or runs commands itself.
          openTerminal: () => true,
          onNotification: notification => this.broadcastTaskNotification(notification),
          focusedTaskId: () => this.currentFocusedTaskId(),
          isWindowFocused: () => this.isWindowFocused(),
        });
        this.supervisor = supervisor;
        const offDurable = supervisor.onDurableEvent((event, taskId) => {
          if (this.supervisor === supervisor) this.broadcastTaskEvent(taskId, event);
        });
        const offStream = supervisor.onTaskStream((frame, taskId) => {
          if (this.supervisor === supervisor) this.broadcastTaskStream(taskId, frame);
        });
        this.supervisorOff = () => {
          offDurable();
          offStream();
        };
        try {
          await supervisor.restore(this.lastSelectedTaskId ?? null);
        } catch (error) {
          logBackend(`[violette-ade] multitask-restore-failed ${describe(error)}`);
        }
        logBackend(
          `[violette-ade] multitask-ready project=${supervisor.projectId} ` +
            `limits=${supervisor.limits.maxLiveSidecars}/${supervisor.limits.maxActiveTasks}/${supervisor.limits.maxTotalTasks}`,
        );
        return;
      } catch (error) {
        if (!isNotGitRepositoryError(error)) {
          logBackend(`[violette-ade] multitask-start-failed ${describe(error)}`);
          throw error;
        }
        logBackend(`[violette-ade] multitask-unavailable fallback=legacy ${describe(error)}`);
      }
    } else {
      // A directory nested inside another Git repository is not its own
      // project root; it keeps the legacy single-task console/runtime.
      logBackend(`[violette-ade] multitask-unavailable fallback=legacy reason=not-git-root`);
    }
    const host = new AdeRuntimeHost({ project, provider });
    this.host = host;
    host.addListener({
      onEvent: event => {
        if (this.host === host) this.broadcastEvent(event);
      },
      onStream: frame => {
        if (this.host === host) this.broadcastStream(frame);
      },
      onConnection: () => {
        if (this.host === host) this.notifyStateChanged();
      },
    });
    await host.start().catch(error => {
      logBackend(`[violette-ade] runtime-start-failed ${describe(error)}`);
    });
  }

  protected async stopHostUnlocked(): Promise<void> {
    const supervisor = this.supervisor;
    this.supervisor = null;
    const off = this.supervisorOff;
    this.supervisorOff = null;
    if (off !== null) {
      try {
        off();
      } catch {
        // A broken listener must not prevent shutdown.
      }
    }
    if (supervisor !== null) {
      try {
        await supervisor.stopAll();
      } catch (error) {
        logBackend(`[violette-ade] supervisor-stop-failed ${describe(error)}`);
      }
    }
    const host = this.host;
    this.host = null;
    if (host !== null) await host.stop();
  }

  protected async hasActiveRunUnlocked(): Promise<boolean> {
    const legacyRun = this.host?.snapshot().currentRun ?? null;
    if (
      legacyRun !== null &&
      (legacyRun.phase === "running" ||
        legacyRun.phase === "blocked" ||
        legacyRun.phase === "cancelling")
    ) {
      return true;
    }
    const supervisor = this.supervisor;
    if (supervisor !== null) {
      const views = await supervisor.listTasks();
      if (views.some(view => view.counts.activeRunId !== null)) return true;
    }
    return false;
  }

  /**
   * Serializes every lifecycle operation and command admission. A second
   * openProject/restart cannot observe or overwrite a host that is still
   * stopping, and no two sidecar writers can be spawned for one backend.
   */
  protected serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.lifecycleChain.then(operation, operation);
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  protected shellState(routeTaskId?: string): ShellState {
    const project = this.project;
    const snapshot: TaskSnapshot | null = this.host?.snapshot() ?? null;
    // State polling only needs identity/cursor. Shipping the whole event
    // history on every connection transition is O(history) RPC traffic; the
    // backlog is fetched through `subscribe(afterSeq)`.
    const taskSummary: TaskSnapshot | null =
      snapshot === null
        ? null
        : { ...snapshot, events: [], visibleEvents: [], streams: [] };
    return {
      project,
      task: taskSummary,
      connection: this.connection,
      backend: {
        backendPid: process.pid,
        backendBootId: this.backendBootId,
        startedAt: this.startedAt,
        port: null,
        appVersion: "0.1.0",
        electronVersion: process.versions.electron ?? null,
        nodeVersion: process.versions.node,
        userDataPath: process.env.VIOLETTE_STATE_DIR ?? "",
      },
      routeTaskMismatch:
        routeTaskId !== undefined &&
        project !== null &&
        routeTaskId !== project.taskId,
    };
  }

  protected backlog(afterSeq: number): Backlog {
    if (this.host === null) {
      return {
        taskId: this.project?.taskId ?? "main",
        fromSeq: afterSeq,
        events: [],
        task: emptySnapshot(this.project?.projectId ?? "unopened", this.project?.taskId ?? "main"),
      };
    }
    return this.host.backlog(afterSeq);
  }

  protected broadcastEvent(event: import("../common/contracts").EventEnvelope): void {
    for (const observer of [...this.eventObservers]) {
      try {
        observer(event);
      } catch {
        // A broken observer must never affect the product event path.
      }
    }
    for (const session of [...this.sessions]) {
      if (!session.wantsTask(event.taskId ?? null)) continue;
      try {
        session.deliverEvent(event);
      } catch {
        this.removeSession(session);
      }
    }
  }

  protected broadcastStream(frame: StreamFrame): void {
    for (const session of [...this.sessions]) {
      if (!session.wantsTask(frame.taskId)) continue;
      try {
        session.deliverStream(frame);
      } catch {
        this.removeSession(session);
      }
    }
  }

  protected notifyStateChanged(): void {
    for (const session of [...this.sessions]) {
      try {
        session.stateChanged();
      } catch {
        this.removeSession(session);
      }
    }
  }

  async dispose(): Promise<void> {
    await this.serialize(async () => {
      await this.stopHostUnlocked();
      this.activeFocusedSession = null;
      this.sessions.clear();
    });
  }

  async onStop(): Promise<void> {
    await this.dispose();
  }
}

class ConnectionSession implements AdeConnectionSession {
  protected closed = false;
  protected closeDisposable: { dispose(): void } | undefined;
  protected subscribedTaskId: string | null = null;
  /** Multi-task: per-window selection (never shared across windows). */
  selectedTaskId: string | null = null;
  /** Multi-task: branch-local task subscriptions pushed to this window. */
  readonly subscribedTaskIds = new Set<string>();
  windowFocused = false;

  constructor(
    protected readonly server: AdeBackendServer,
    protected readonly client: AdeFrontendClient,
  ) {}

  get routeTaskId(): string | null {
    return this.subscribedTaskId;
  }

  clearTaskRoute(): void {
    this.subscribedTaskId = null;
  }

  clearMultiTaskState(): void {
    this.selectedTaskId = null;
    this.subscribedTaskIds.clear();
  }

  getState(routeTaskId?: string): Promise<ShellState | MultiTaskShellState> {
    return this.server.getStateForSession(this, this.subscribedTaskId ?? routeTaskId);
  }

  openProject(root: string): Promise<ShellState> {
    return this.server.openProject(root);
  }

  closeProject(): Promise<ShellState> {
    return this.server.closeProject();
  }

  async subscribe(taskId: string, afterSeq: number): Promise<Backlog> {
    const backlog = await this.server.subscribe(taskId, afterSeq);
    this.subscribedTaskId = taskId;
    logBackend(
      `[violette-ade] subscribe task=${taskId} afterSeq=${afterSeq} replayed=${backlog.events.length}`,
    );
    return backlog;
  }

  startRun(
    targetOrObjective: string,
    objectiveOrMessage: string,
    message?: string,
  ): Promise<CommandOutcome> {
    if (message !== undefined) {
      return this.server.multiStartRun(targetOrObjective, objectiveOrMessage, message);
    }
    return this.server.startRun(targetOrObjective, objectiveOrMessage);
  }

  cancelRun(
    reasonOrTaskId: string | null,
    reason?: string | null,
  ): Promise<CommandOutcome> {
    if (reason !== undefined) {
      return this.server.multiCancelRun(reasonOrTaskId ?? "", reason);
    }
    return this.server.cancelRun(reasonOrTaskId);
  }

  decideTool(
    inputOrToolCallId: ToolDecisionInput | string,
    proposalHash?: string,
    decision?: "approve" | "deny",
    reason?: string | null,
  ): Promise<CommandOutcome> {
    if (typeof inputOrToolCallId === "object" && inputOrToolCallId !== null) {
      return this.server.multiDecideTool(inputOrToolCallId);
    }
    return this.server.decideTool(
      inputOrToolCallId,
      proposalHash ?? "",
      decision ?? "approve",
      reason ?? null,
    );
  }

  reconcileTool(
    taskIdOrToolCallId: string,
    inputOrResolution:
      | {
          toolCallId: string;
          resolution: "applied" | "not_applied";
          decisionId: string;
          note: string | null;
        }
      | "applied"
      | "not_applied",
    decisionId?: string,
    note?: string | null,
  ): Promise<CommandOutcome> {
    if (typeof inputOrResolution === "object" && inputOrResolution !== null) {
      return this.server.multiReconcileTool(taskIdOrToolCallId, inputOrResolution);
    }
    return this.server.reconcileTool(
      taskIdOrToolCallId,
      inputOrResolution,
      decisionId ?? "",
      note ?? null,
    );
  }

  decideToolOnly(
    toolCallId: string,
    proposalHash: string,
    decision: "approve" | "deny",
    reason: string | null,
  ): Promise<CommandOutcome> {
    return this.server.decideToolOnly(toolCallId, proposalHash, decision, reason);
  }

  executeTool(
    toolCallIdOrTaskId: string,
    proposalHashOrToolCallId?: string,
    proposalHash?: string,
  ): Promise<CommandOutcome> {
    if (proposalHash !== undefined) {
      return this.server.multiExecuteTool(
        toolCallIdOrTaskId,
        proposalHashOrToolCallId ?? "",
        proposalHash,
      );
    }
    return this.server.executeTool(toolCallIdOrTaskId, proposalHashOrToolCallId ?? "");
  }

  proposeWrite(targetPath: string, content: string): Promise<CommandOutcome> {
    return this.server.proposeWrite(targetPath, content);
  }

  getE2eInfo(): Promise<E2eInfo> {
    return this.server.getE2eInfo();
  }

  getRuntimeInfo(): Promise<E2eRuntimeInfo> {
    return this.server.getRuntimeInfo();
  }

  canonHead(): Promise<{ seq: number; sha256: string; path: string }> {
    return this.server.canonHead();
  }

  getReview(toolCallIdOrTaskId: string, toolCallId?: string): Promise<ReviewDocument> {
    if (toolCallId !== undefined) {
      return this.server.multiGetReview(toolCallIdOrTaskId, toolCallId);
    }
    return this.server.getReview(toolCallIdOrTaskId);
  }

  getCommandProposal(input: CommandProposalRequest): Promise<CommandProposalReadResult> {
    return this.server.getCommandProposalForSession(this, input);
  }

  getCommandOutput(input: CommandOutputRequest): Promise<CommandOutputReadResult> {
    return this.server.getCommandOutputForSession(this, input);
  }

  proposeCommand(input: ProposeCommandInput): Promise<CommandOutcome> {
    return this.server.proposeCommand(input, this);
  }

  getBackendInfo(): Promise<BackendInfo> {
    return this.server.getBackendInfo();
  }

  restartRuntime(): Promise<ShellState> {
    return this.server.restartRuntime();
  }

  getProviderSettings(): Promise<ProviderSettingsView> {
    return this.server.getProviderSettings();
  }

  saveProviderSettings(input: ProviderSettingsInput): Promise<ProviderSettingsResult> {
    return this.server.saveProviderSettings(input);
  }

  deleteProviderSettings(): Promise<ProviderSettingsResult> {
    return this.server.deleteProviderSettings();
  }

  testProviderConnection(): Promise<ProviderTestResult> {
    return this.server.testProviderConnection();
  }

  getTestInfo(): Promise<Record<string, unknown>> {
    return this.server.getTestInfo();
  }

  // ---------------------------------------------------------- multi-task UI

  listTasks(): Promise<ShellTaskSummaryView[]> {
    return this.server.multiListTasks();
  }

  createTask(input: CreateTaskInput): Promise<ShellTaskSummaryView> {
    return this.server.multiCreateTask(input);
  }

  selectTask(taskId: string): Promise<MultiTaskShellState> {
    return this.server.multiSelectTask(this, taskId);
  }

  archiveTask(taskId: string): Promise<ShellTaskSummaryView> {
    return this.server.multiArchiveTask(taskId);
  }

  unarchiveTask(taskId: string): Promise<ShellTaskSummaryView> {
    return this.server.multiUnarchiveTask(taskId);
  }

  removeTask(input: RemoveTaskInput): Promise<void> {
    return this.server.multiRemoveTask(input);
  }

  subscribeTask(taskId: string, afterSeq: number): Promise<Backlog> {
    return this.server.multiSubscribeTask(this, taskId, afterSeq);
  }

  markTaskViewed(taskId: string, throughSeq: number): Promise<TaskUnreadState> {
    return this.server.multiMarkTaskViewed(taskId, throughSeq);
  }

  mergeTask(input: MergeTaskInput): Promise<MergeOutcome> {
    return this.server.multiMergeTask(input);
  }

  mergeReadiness(taskId: string): Promise<MergeReadiness> {
    return this.server.multiMergeReadiness(taskId);
  }

  openTerminalInWorktree(taskId: string): Promise<TerminalOpenResult> {
    return this.server.multiOpenTerminalInWorktree(taskId);
  }

  pauseTask(taskId: string): Promise<ShellTaskSummaryView> {
    return this.server.multiPauseTask(taskId);
  }

  getLimits(): Promise<TaskLimits> {
    return this.server.multiGetLimits();
  }

  notifyWindowFocus(focused: boolean): void {
    this.server.notifyWindowFocus(this, focused);
  }

  wantsTask(taskId: string | null): boolean {
    // A connection that has not completed a scoped subscribe must not receive
    // any task/branch event. Runtime-scoped events go only to subscribed
    // windows; backlog replay covers the rest.
    if (this.closed || this.subscribedTaskId === null) return false;
    return taskId === null || taskId === this.subscribedTaskId;
  }

  wantsTaskEvent(taskId: string): boolean {
    if (this.closed) return false;
    return this.subscribedTaskIds.has(taskId) || this.selectedTaskId === taskId;
  }

  deliverTaskEvent(
    taskId: string,
    event: import("../common/contracts").EventEnvelope,
  ): void {
    if (this.closed) return;
    const client = this.client as AdeFrontendClient & {
      deliverTaskEvent?: (id: string | null, value: import("../common/contracts").EventEnvelope) => void;
    };
    if (typeof client.deliverTaskEvent === "function") {
      client.deliverTaskEvent(taskId, event);
    } else {
      this.client.deliverEvent(event);
    }
  }

  deliverTaskNotification(notification: HostTaskNotification): void {
    if (this.closed) return;
    const client = this.client as AdeFrontendClient & {
      deliverTaskNotification?: (value: TaskNotification) => void;
    };
    if (typeof client.deliverTaskNotification === "function") {
      client.deliverTaskNotification(notification);
    } else {
      this.client.stateChanged();
    }
  }

  deliverEvent(event: import("../common/contracts").EventEnvelope): void {
    if (this.closed) return;
    this.client.deliverEvent(event);
  }

  deliverStream(frame: StreamFrame): void {
    if (this.closed) return;
    this.client.deliverStream(frame);
  }

  stateChanged(): void {
    if (this.closed) return;
    this.client.stateChanged();
  }

  setCloseDisposable(disposable: { dispose(): void }): void {
    this.closeDisposable = disposable;
  }

  close(): void {
    this.closed = true;
    this.subscribedTaskIds.clear();
    try {
      this.closeDisposable?.dispose();
    } catch {
      // Channel already gone.
    }
    this.closeDisposable = undefined;
  }
}

function cloneConnection(info: RuntimeConnectionInfo): RuntimeConnectionInfo {
  return {
    ...info,
    provider: { ...info.provider },
    lastExit: info.lastExit === null ? null : { ...info.lastExit },
    stderrTail: [...info.stderrTail],
  };
}

function isNotGitRepositoryError(error: unknown): boolean {
  return (
    isTaskHostError(error) &&
    error.code === "TASK_WORKTREE_INVALID" &&
    /not a Git repository/i.test(error.message)
  );
}

/** A project is an independent Git repository only when `.git` is at its root. */
function isGitProjectRoot(root: string): boolean {
  try {
    return fs.existsSync(path.join(root, ".git"));
  } catch {
    return false;
  }
}

/**
 * TaskHostError is a host/UI-local error. It is serialized across the Theia
 * RPC boundary as a plain `{code, message, retryable}` object (never as a
 * runtime wire VioletteError) so the UI can map it to local copy.
 */
function rethrowTaskError(error: unknown): never {
  if (isTaskHostError(error)) {
    throw {
      code: error.code satisfies TaskHostErrorCode,
      message: error.message,
      retryable: error.retryable,
    };
  }
  if (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string" &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    throw error;
  }
  throw {
    code: "INTERNAL_ERROR",
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}

function localError(code: VioletteError["code"], message: string): CommandOutcome {
  return {
    ok: false,
    commandId: null,
    error: { code, message, retryable: false },
  };
}

function payloadToolCallId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const value = (payload as { toolCallId?: unknown }).toolCallId;
  return typeof value === "string" ? value : null;
}

function emptySnapshot(projectId: string, taskId: string): TaskSnapshot {
  return {
    contractVersion: "2.0.0",
    projectId,
    taskId,
    lastSeq: -1,
    events: [],
    visibleEvents: [],
    runs: [],
    currentRunId: null,
    currentRun: null,
    tools: {},
    pendingApprovals: [],
    unresolvedOutcomes: [],
    runtime: {
      runtimeId: null,
      previousRuntimeId: null,
      restarted: false,
      recoveredTools: 0,
      unresolvedOutcomes: 0,
      platform: null,
      nodeVersion: null,
      pid: null,
    },
    streams: [],
    duplicatesIgnored: 0,
    outOfOrderBuffered: 0,
    rejected: [],
  };
}

function logBackend(message: string): void {
  console.info(message);
  const target = process.env.VIOLETTE_BACKEND_LOG;
  if (!target) return;
  try {
    fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
    fs.appendFileSync(path.resolve(target), `${new Date().toISOString()} ${message}\n`, "utf8");
  } catch {
    // Diagnostics must not affect the backend.
  }
}

function describe(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    const candidate = error as { code: string; message?: string };
    return `${candidate.code}: ${candidate.message ?? ""}`.trim();
  }
  return error instanceof Error ? error.message : String(error);
}

export type { EventType };
