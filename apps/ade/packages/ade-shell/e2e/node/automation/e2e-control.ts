/**
 * Designated E2E build automation control adapter.
 *
 * `scripts/build-e2e.mjs` copies this template over the normal-build stub
 * before compiling. It is present only in the explicitly designated E2E
 * artifact AND only activated when the backend satisfies both the build-time
 * constant and runtime launch gates (`NOVAADE_E2E=1`, E2E root,
 * `NOVAADE_AUTOMATION=e2e`).
 *
 * Every method maps to an existing product backend operation that already
 * drives the real A3 sidecar through the product client. This file adds no
 * provider-turn or run-completion RPC, allocates no seq, and writes no Canon
 * row. The named-fault adapter only kills the already-running sidecar process
 * so crash/restart recovery can be exercised.
 */
import {
  sanitizeCommandOutcome,
  type AutomationControlBinding,
  type AutomationControlHandler,
  type AutomationHandlerContext,
} from "@novaade/automation-api/server";
import { automationError, isRecord } from "@novaade/automation-api/protocol";
import type { AutomationE2eControlDeps } from "./e2e-deps";

const E2E_AUTOMATION_MARKER = "__novaadeAutomationE2E";
const globalRecord = globalThis as unknown as Record<string, unknown>;
globalRecord[E2E_AUTOMATION_MARKER] = true;

const NAMED_FAULTS = new Set(["sidecar.crash"]);

interface ArmedFault {
  name: string;
  trigger: "after-response" | "next-command";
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

function createNamedFaultAdapter(deps: AutomationE2eControlDeps): {
  arm(
    name: string,
    trigger: "after-response" | "next-command",
    context: AutomationHandlerContext,
  ): Record<string, unknown>;
  takeNext(context: AutomationHandlerContext): void;
} {
  let armed: ArmedFault | null = null;
  const fire = (name: string, context: AutomationHandlerContext): void => {
    if (!NAMED_FAULTS.has(name)) {
      throw automationError("FAULT_UNKNOWN", "named fault is not registered", false);
    }
    if (name === "sidecar.crash") {
      context.afterRespond(() => {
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
    arm(name, trigger, context) {
      if (!NAMED_FAULTS.has(name)) {
        throw automationError("FAULT_UNKNOWN", "named fault is not registered", false);
      }
      if (trigger === "after-response") {
        fire(name, context);
        return { armed: true, name, trigger, fired: "after-response" };
      }
      armed = { name, trigger };
      return { armed: true, name, trigger, fired: null };
    },
    takeNext(context) {
      if (armed === null) return;
      const current = armed;
      armed = null;
      fire(current.name, context);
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
      const outcome = await deps.server.startRun(objective, message);
      return sanitizeCommandOutcome(outcome);
    }),

    cancelRun: withFaultTrigger(async params => {
      const reason = optionalString(params, "reason", 8_192);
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
      const outcome = await deps.server.reconcileTool(
        toolCallId,
        resolution,
        decisionId,
        note,
      );
      return sanitizeCommandOutcome(outcome);
    }),

    restartSidecar: withFaultTrigger(async () => {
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
      context.afterRespond(() => {
        setImmediate(() => {
          process.exit(0);
        });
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
      return faults.arm(name, rawTrigger, context);
    },
  };

  return { methods };
}
