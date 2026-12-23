/**
 * Designated E2E build automation control adapter.
 *
 * `scripts/build-e2e.mjs` copies this template over the normal-build stub
 * before compiling. It is present only in the explicitly designated E2E
 * artifact AND only activated when the backend satisfies both the build-time
 * constant and runtime launch gates (`VIOLETTE_E2E=1`, E2E root,
 * `VIOLETTE_AUTOMATION=e2e`).
 *
 * Every method maps to an existing product backend operation that already
 * drives the real A3 sidecar through the product client. When the backend
 * exposes a multi-task `TaskSupervisor`, a `taskId` parameter routes control
 * to exactly that task (or the focused task when omitted). This file adds no
 * provider-turn or run-completion RPC, allocates no seq, and writes no Canon
 * row. The named-fault adapter only kills the already-running sidecar process
 * so crash/restart recovery can be exercised.
 */
import {
  redactText,
  sanitizeCommandOutcome,
  type AutomationControlBinding,
  type AutomationControlHandler,
  type AutomationHandlerContext,
} from "@violette/automation-api/server";
import {
  automationError,
  isRecord,
  type AutomationControlOutcome,
} from "@violette/automation-api/protocol";
import type { AutomationE2eControlDeps } from "./e2e-deps";

const E2E_AUTOMATION_MARKER = "__violetteAutomationE2E";
const globalRecord = globalThis as unknown as Record<string, unknown>;
globalRecord[E2E_AUTOMATION_MARKER] = true;

const NAMED_FAULTS = new Set(["sidecar.crash"]);

interface ArmedFault {
  name: string;
  trigger: "after-response" | "next-command";
  taskId: string | null;
}

function requireString(
  params: Record<string, unknown>,
  key: string,
  maxLength: number,
): string {
  const value = params[key];
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw automationError("INVALID_PARAMS", `Parameter '${key}' is required.`);
  }
  return value;
}

function optionalString(
  params: Record<string, unknown>,
  key: string,
  maxLength: number,
): string | null {
  const value = params[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > maxLength) {
    throw automationError("INVALID_PARAMS", `Parameter '${key}' must be a string.`);
  }
  return value;
}

function optionalTaskId(params: Record<string, unknown>): string | null {
  return optionalString(params, "taskId", 128);
}

function outcomeFromError(error: unknown): AutomationControlOutcome {
  const record = isRecord(error) ? error : {};
  const code = typeof record["code"] === "string" ? record["code"] : "INTERNAL_ERROR";
  const rawMessage = typeof record["message"] === "string" ? record["message"] : "task control failed";
  return {
    ok: false,
    commandId: null,
    replayed: false,
    result: null,
    error: automationError(code, redactText(rawMessage, [], 512), record["retryable"] === true),
    runId: null,
  };
}

function resolvedTaskId(
  deps: AutomationE2eControlDeps,
  params: Record<string, unknown>,
): string | null {
  const explicit = optionalTaskId(params);
  if (explicit !== null) return explicit;
  const supervisor = deps.taskSupervisor ?? null;
  return supervisor === null ? null : supervisor.getFocusedTaskId();
}

function createNamedFaultAdapter(deps: AutomationE2eControlDeps): {
  arm(
    name: string,
    trigger: "after-response" | "next-command",
    context: AutomationHandlerContext,
    taskId: string | null,
  ): Record<string, unknown>;
  takeNext(context: AutomationHandlerContext): void;
} {
  let armed: ArmedFault | null = null;
  const killTaskSidecar = async (taskId: string): Promise<void> => {
    const supervisor = deps.taskSupervisor ?? null;
    if (supervisor === null) return;
    const view = await supervisor.getTask(taskId).catch(() => null);
    const pid = view?.runtime.sidecarPid ?? view?.runtime.connection.pid ?? null;
    if (pid === null) return;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The sidecar may already have exited; the host still restarts it.
    }
  };
  const fire = (
    name: string,
    context: AutomationHandlerContext,
    taskId: string | null,
  ): void => {
    if (!NAMED_FAULTS.has(name)) {
      throw automationError("FAULT_UNKNOWN", "named fault is not registered", false);
    }
    if (name === "sidecar.crash") {
      context.afterRespond(() => {
        if (taskId !== null) {
          void killTaskSidecar(taskId);
          return;
        }
        const snapshot = deps.readBackend.snapshot();
        const connection = isRecord(snapshot.connection) ? snapshot.connection : {};
        const pid = typeof connection.pid === "number" ? connection.pid : null;
        if (pid === null) return;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // The sidecar may already have exited; the host still restarts it.
        }
      });
    }
  };
  return {
    arm(name, trigger, context, taskId) {
      if (!NAMED_FAULTS.has(name)) {
        throw automationError("FAULT_UNKNOWN", "named fault is not registered", false);
      }
      if (trigger === "after-response") {
        fire(name, context, taskId);
        return { armed: true, name, trigger, fired: "after-response" };
      }
      armed = { name, trigger, taskId };
      return { armed: true, name, trigger, fired: null };
    },
    takeNext(context) {
      if (armed === null) return;
      const current = armed;
      armed = null;
      fire(current.name, context, current.taskId);
    },
  };
}

export function createAutomationE2eControl(
  deps: AutomationE2eControlDeps,
): AutomationControlBinding | null {
  const faults = createNamedFaultAdapter(deps);

  const withFaultTrigger = (
    handler: AutomationControlHandler,
  ): AutomationControlHandler => {
    return async (params, context) => {
      const result = await handler(params, context);
      faults.takeNext(context);
      return result;
    };
  };

  const methods: Record<string, AutomationControlHandler> = {
    startTask: withFaultTrigger(async params => {
      const message = requireString(params, "message", 256 * 1024);
      const objective = optionalString(params, "objective", 4_096) ?? "";
      const supervisor = deps.taskSupervisor ?? null;
      const taskId = resolvedTaskId(deps, params);
      if (supervisor !== null && taskId !== null) {
        try {
          const outcome = await supervisor.startRun(taskId, objective, message);
          return sanitizeCommandOutcome(outcome);
        } catch (error) {
          return outcomeFromError(error);
        }
      }
      const outcome = await deps.server.startRun(objective, message);
      return sanitizeCommandOutcome(outcome);
    }),

    cancelRun: withFaultTrigger(async params => {
      const reason = optionalString(params, "reason", 8_192);
      const supervisor = deps.taskSupervisor ?? null;
      const taskId = resolvedTaskId(deps, params);
      if (supervisor !== null && taskId !== null) {
        try {
          const outcome = await supervisor.cancelRun(taskId, reason);
          return sanitizeCommandOutcome(outcome);
        } catch (error) {
          return outcomeFromError(error);
        }
      }
      const outcome = await deps.server.cancelRun(reason);
      return sanitizeCommandOutcome(outcome);
    }),

    decideTool: withFaultTrigger(async params => {
      const toolCallId = requireString(params, "toolCallId", 256);
      const proposalHash = requireString(params, "proposalHash", 256);
      const decision = requireString(params, "decision", 16);
      if (decision !== "approve" && decision !== "deny") {
        throw automationError("INVALID_PARAMS", "Parameter 'decision' must be approve or deny.");
      }
      const reason = optionalString(params, "reason", 8_192);
      const supervisor = deps.taskSupervisor ?? null;
      const taskId = resolvedTaskId(deps, params);
      if (supervisor !== null && taskId !== null) {
        try {
          const snapshot = supervisor.getTaskSnapshot(taskId);
          const pending = snapshot?.pendingApprovals.find(item => item.toolCallId === toolCallId);
          const tool = snapshot?.tools[toolCallId];
          const rawBase = params["baseContentHash"];
          const baseContentHash =
            typeof rawBase === "string"
              ? rawBase
              : rawBase === null
                ? null
                : pending?.baseContentHash ?? tool?.baseContentHash ?? null;
          const outcome = await supervisor.decideTool(
            taskId,
            {
              taskId,
              toolCallId,
              proposalHash,
              baseContentHash,
              decision,
              reason,
            },
            { executeAfterApproval: false },
          );
          return sanitizeCommandOutcome(outcome);
        } catch (error) {
          return outcomeFromError(error);
        }
      }
      const outcome = await deps.server.decideToolOnly(
        toolCallId,
        proposalHash,
        decision,
        reason,
      );
      return sanitizeCommandOutcome(outcome);
    }),

    executeTool: withFaultTrigger(async params => {
      const toolCallId = requireString(params, "toolCallId", 256);
      const proposalHash = requireString(params, "proposalHash", 256);
      const supervisor = deps.taskSupervisor ?? null;
      const taskId = resolvedTaskId(deps, params);
      if (supervisor !== null && taskId !== null) {
        try {
          const outcome = await supervisor.executeTool(taskId, toolCallId, proposalHash);
          return sanitizeCommandOutcome(outcome);
        } catch (error) {
          return outcomeFromError(error);
        }
      }
      const outcome = await deps.server.executeTool(toolCallId, proposalHash);
      return sanitizeCommandOutcome(outcome);
    }),

    reconcileTool: withFaultTrigger(async params => {
      const toolCallId = requireString(params, "toolCallId", 256);
      const resolution = requireString(params, "resolution", 32);
      if (resolution !== "applied" && resolution !== "not_applied") {
        throw automationError(
          "INVALID_PARAMS",
          "Parameter 'resolution' must be applied or not_applied.",
        );
      }
      const decisionId = requireString(params, "decisionId", 256);
      const note = optionalString(params, "note", 8_192);
      const supervisor = deps.taskSupervisor ?? null;
      const taskId = resolvedTaskId(deps, params);
      if (supervisor !== null && taskId !== null) {
        try {
          const outcome = await supervisor.reconcileTool(taskId, {
            toolCallId,
            resolution,
            decisionId,
            note,
          });
          return sanitizeCommandOutcome(outcome);
        } catch (error) {
          return outcomeFromError(error);
        }
      }
      const outcome = await deps.server.reconcileTool(
        toolCallId,
        resolution,
        decisionId,
        note,
      );
      return sanitizeCommandOutcome(outcome);
    }),

    restartSidecar: withFaultTrigger(async params => {
      const taskId = optionalTaskId(params);
      const supervisor = deps.taskSupervisor ?? null;
      if (supervisor !== null && taskId !== null) {
        const view = await supervisor.restartTaskSidecar(taskId);
        return {
          restarted: true,
          taskId,
          runtimeState: view.runtime.connection.status,
          sidecarPid: view.runtime.sidecarPid,
          backendPid: process.pid,
          headSeq: view.runtime.connection.headSeq,
        };
      }
      const state = await deps.server.restartRuntime();
      return {
        restarted: true,
        runtimeState: state.connection.status,
        sidecarPid: state.connection.pid,
        backendPid: state.backend.backendPid,
        headSeq: state.connection.headSeq,
      };
    }),

    restartBackend: withFaultTrigger(async (_params, context) => {
      const backendPid = process.pid;
      const bootId = deps.server.backendBootId;
      // Stop the task supervisor/sidecars (and any legacy host) cleanly
      // before terminating the backend process. On Windows Theia's
      // synchronous exit-time process-tree cleanup can hang once the backend
      // has owned sidecar children, so the terminated process bypasses that
      // exit hook after the response is sent.
      await deps.server.dispose().catch(() => undefined);
      context.afterRespond(() => {
        if (process.platform === "win32") {
          try {
            process.kill(process.pid, "SIGKILL");
          } catch {
            process.exit(1);
          }
        } else {
          process.exit(0);
        }
      });
      return { scheduled: true, backendPid, bootId };
    }),

    armNamedFault: async (params, context) => {
      const name = requireString(params, "name", 128);
      const rawTrigger = optionalString(params, "trigger", 32) ?? "after-response";
      if (rawTrigger !== "after-response" && rawTrigger !== "next-command") {
        throw automationError(
          "INVALID_PARAMS",
          "Parameter 'trigger' must be after-response or next-command.",
        );
      }
      const taskId = optionalTaskId(params);
      return faults.arm(name, rawTrigger, context, taskId);
    },
  };

  return { methods };
}
