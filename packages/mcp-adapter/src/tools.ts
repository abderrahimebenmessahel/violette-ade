/**
 * Typed MCP tool catalog mapped one-to-one to canonical Automation API methods.
 *
 * Read-only tools map to the read-only diagnostics methods and are always
 * available. Control tools map only to existing gated control methods and are
 * exposed only when both the adapter and the Automation API server are in the
 * E2E profile. No tool re-implements framing, auth, sanitization, or event
 * waiting: every call goes through @violette/automation-api.
 */
import {
  AutomationClientError,
  automationError,
  type AutomationClient,
  type AutomationEvent,
  type AutomationProfile,
} from "@violette/automation-api";
import type { JsonSchema } from "./validate.ts";

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  profile: "read-only" | "control";
  /** Canonical Automation API method (or client helper) this tool maps to. */
  automationMethod: string;
  annotations: ToolAnnotations;
  inputSchema: JsonSchema;
  invoke(
    client: AutomationClient,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
}

const NO_ARGS_SCHEMA: JsonSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const WAIT_EVENT_DEFAULT_TIMEOUT_MS = 30_000;
const WAIT_EVENT_MAX_TIMEOUT_MS = 300_000;
const MAX_MESSAGE_LENGTH = 100_000;
const MAX_REASON_LENGTH = 4_096;
const MAX_ID_LENGTH = 256;
const MAX_TASK_ID_LENGTH = 128;
const MAX_TYPES = 64;
const MAX_EVENT_LIMIT = 1_000;
const MAX_ERROR_LIMIT = 200;

function readOnlyAnnotations(): ToolAnnotations {
  return {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
}

function controlAnnotations(): ToolAnnotations {
  return {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  };
}

function stringParam(description: string, maxLength = MAX_ID_LENGTH): JsonSchema {
  return {
    type: "string",
    minLength: 1,
    maxLength,
    description,
  };
}

function taskIdParam(description: string): JsonSchema {
  return stringParam(description, MAX_TASK_ID_LENGTH);
}

function eventTypesSchema(): JsonSchema {
  return {
    type: "array",
    items: { type: "string", minLength: 1, maxLength: 128 },
    maxItems: MAX_TYPES,
    description: "Optional durable event type allowlist.",
  };
}

function stringValue(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  return typeof value === "string" ? value : "";
}

function optionalStringValue(
  params: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = params[key];
  return typeof value === "string" ? value : undefined;
}

function nullableStringValue(
  params: Record<string, unknown>,
  key: string,
): string | null {
  const value = params[key];
  if (typeof value === "string") return value;
  return null;
}

function integerValue(
  params: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = params[key];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function booleanValue(
  params: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = params[key];
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayValue(
  params: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = params[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

/**
 * Resolve an optional tool `taskId` argument. When omitted, the focused/default
 * task reported by `getStatus` is resolved explicitly and used for the call so
 * the adapter never relies on an implicit cross-task fallback.
 */
async function resolveTaskId(
  client: AutomationClient,
  params: Record<string, unknown>,
): Promise<string> {
  const explicit = optionalStringValue(params, "taskId");
  if (explicit !== undefined) return explicit;
  const status = await client.getStatus();
  const focused = status.task?.taskId;
  if (typeof focused !== "string" || focused.length === 0) {
    throw new AutomationClientError(
      automationError("TASK_NOT_FOUND", "no focused or default task is available", false),
    );
  }
  return focused;
}

const OPTIONAL_TASK_ID_DESCRIPTION =
  "Optional task identifier. When omitted, the focused/default task reported by getStatus is used.";

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: "violette_status",
    title: "Violette ADE status",
    description:
      "Get Violette ADE runtime, backend/sidecar PID, contract/protocol, provider summary, task counts, and active automation profile/methods. Read-only diagnostics.",
    profile: "read-only",
    automationMethod: "getStatus",
    annotations: readOnlyAnnotations(),
    inputSchema: NO_ARGS_SCHEMA,
    invoke: client => client.getStatus(),
  },
  {
    name: "violette_provider_status",
    title: "Violette ADE provider status",
    description:
      "Get sanitized provider configuration status and runtime provider summary. Never returns SecretRef values, credentials, or URL credentials/query strings.",
    profile: "read-only",
    automationMethod: "getProviderStatus",
    annotations: readOnlyAnnotations(),
    inputSchema: NO_ARGS_SCHEMA,
    invoke: client => client.getProviderStatus(),
  },
  {
    name: "violette_list_tasks",
    title: "Violette ADE task list",
    description:
      "List sanitized task summaries (task ids, titles, states, branch/worktree metadata, runtime slots, counters, and limits). Metadata only; no events, file content, or other task data.",
    profile: "read-only",
    automationMethod: "listTasks",
    annotations: readOnlyAnnotations(),
    inputSchema: NO_ARGS_SCHEMA,
    invoke: client => client.listTasks(),
  },
  {
    name: "violette_task",
    title: "Violette ADE task snapshot",
    description:
      "Get the sanitized task snapshot for the scoped task: runs, tool metadata, pending approvals, unresolved outcomes, and optional batch diagnostics. No raw events or file content. Optional taskId defaults to the focused/default task reported by getStatus.",
    profile: "read-only",
    automationMethod: "getTask",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam(OPTIONAL_TASK_ID_DESCRIPTION),
      },
      additionalProperties: false,
    },
    invoke: async (client, params) =>
      client.getTask({ taskId: await resolveTaskId(client, params) }),
  },
  {
    name: "violette_run",
    title: "Violette ADE run detail",
    description:
      "Get sanitized detail for one run in the scoped task: state, provider turn summaries, tools, approvals, errors, and bounded sanitized events. Raw provider text and file content are omitted. Optional taskId defaults to the focused/default task reported by getStatus.",
    profile: "read-only",
    automationMethod: "getRun",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam(OPTIONAL_TASK_ID_DESCRIPTION),
        runId: stringParam("Run identifier to inspect."),
        eventLimit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_EVENT_LIMIT,
          description: "Maximum bounded run events to include (default 200, max 1000).",
        },
      },
      required: ["runId"],
      additionalProperties: false,
    },
    invoke: async (client, params) => {
      const taskId = await resolveTaskId(client, params);
      const eventLimit = integerValue(params, "eventLimit");
      return client.getRun({
        taskId,
        runId: stringValue(params, "runId"),
        ...(eventLimit === undefined ? {} : { eventLimit }),
      });
    },
  },
  {
    name: "violette_events",
    title: "Violette ADE durable events",
    description:
      "Page sanitized durable Canon events for the scoped task in ascending seq order after afterSeq. Supports a bounded limit and event type allowlist. Raw payload fields are never returned. Optional taskId defaults to the focused/default task reported by getStatus.",
    profile: "read-only",
    automationMethod: "listEvents",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam(OPTIONAL_TASK_ID_DESCRIPTION),
        afterSeq: {
          type: "integer",
          minimum: -1,
          maximum: Number.MAX_SAFE_INTEGER,
          description: "Return events with seq greater than afterSeq (default -1).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_EVENT_LIMIT,
          description: "Maximum events to return (default 200, max 1000).",
        },
        types: eventTypesSchema(),
        runId: stringParam("Optional run filter.", MAX_ID_LENGTH),
      },
      additionalProperties: false,
    },
    invoke: async (client, params) => {
      const taskId = await resolveTaskId(client, params);
      const afterSeq = integerValue(params, "afterSeq");
      const limit = integerValue(params, "limit");
      const types = stringArrayValue(params, "types");
      const runId = optionalStringValue(params, "runId");
      return client.listEvents({
        taskId,
        ...(afterSeq === undefined ? {} : { afterSeq }),
        ...(limit === undefined ? {} : { limit }),
        ...(types === undefined || types.length === 0 ? {} : { types }),
        ...(runId === undefined ? {} : { runId }),
      });
    },
  },
  {
    name: "violette_errors",
    title: "Violette ADE recent errors",
    description:
      "Get recent sanitized error entries for the scoped task (provider/run/tool failures and unresolved outcomes) joined with provider/tool/batch metadata, newest first, plus runtime state. Optional taskId defaults to the focused/default task reported by getStatus.",
    profile: "read-only",
    automationMethod: "getRecentErrors",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam(OPTIONAL_TASK_ID_DESCRIPTION),
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_ERROR_LIMIT,
          description: "Maximum error entries to return (default 50, max 200).",
        },
      },
      additionalProperties: false,
    },
    invoke: async (client, params) => {
      const taskId = await resolveTaskId(client, params);
      const limit = integerValue(params, "limit");
      return client.getRecentErrors({
        taskId,
        ...(limit === undefined ? {} : { limit }),
      });
    },
  },
  {
    name: "violette_processes",
    title: "Violette ADE runtime processes",
    description:
      "Get explicit backend PID and scoped-task sidecar PID/state/liveness plus the observed process list. Read-only diagnostics. Optional taskId defaults to the focused/default task reported by getStatus.",
    profile: "read-only",
    automationMethod: "getRuntimeProcesses",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam(OPTIONAL_TASK_ID_DESCRIPTION),
      },
      additionalProperties: false,
    },
    invoke: async (client, params) =>
      client.getRuntimeProcesses({ taskId: await resolveTaskId(client, params) }),
  },
  {
    name: "violette_review",
    title: "Violette ADE review document",
    description:
      "Get review metadata for a tool call in the scoped task. Content is metadata-only (before/after/diff text null) unless includeContent=true is explicitly set, which returns bounded (64 KiB per field) redacted content. Optional taskId defaults to the focused/default task reported by getStatus.",
    profile: "read-only",
    automationMethod: "getReview",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam(OPTIONAL_TASK_ID_DESCRIPTION),
        toolCallId: stringParam("Tool call identifier to review."),
        includeContent: {
          type: "boolean",
          description:
            "Explicit opt-in for bounded redacted before/after/diff content. Defaults to false (metadata only).",
        },
      },
      required: ["toolCallId"],
      additionalProperties: false,
    },
    invoke: async (client, params) =>
      client.getReview({
        taskId: await resolveTaskId(client, params),
        toolCallId: stringValue(params, "toolCallId"),
        includeContent: booleanValue(params, "includeContent") === true,
      }),
  },
  {
    name: "violette_wait_event",
    title: "Violette ADE wait for event",
    description:
      "Wait for the first matching durable event in the scoped task using a server-pushed subscription (no polling or fixed sleeps). Optional afterSeq defaults to the current task head; timeout defaults to 30000 ms and is bounded. Optional taskId defaults to the focused/default task reported by getStatus.",
    profile: "read-only",
    automationMethod: "waitForEvent",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam(OPTIONAL_TASK_ID_DESCRIPTION),
        afterSeq: {
          type: "integer",
          minimum: -1,
          maximum: Number.MAX_SAFE_INTEGER,
          description:
            "Wait for events with seq greater than afterSeq. When omitted the current task head is captured first.",
        },
        timeoutMs: {
          type: "integer",
          minimum: 0,
          maximum: WAIT_EVENT_MAX_TIMEOUT_MS,
          description: "Wait timeout in milliseconds (default 30000, max 300000).",
        },
        runId: stringParam("Optional run filter.", MAX_ID_LENGTH),
        types: eventTypesSchema(),
      },
      additionalProperties: false,
    },
    invoke: async (client, params, signal) => {
      const taskId = await resolveTaskId(client, params);
      const types = stringArrayValue(params, "types");
      const runId = optionalStringValue(params, "runId");
      const afterSeq = integerValue(params, "afterSeq");
      const timeoutMs =
        integerValue(params, "timeoutMs") ?? WAIT_EVENT_DEFAULT_TIMEOUT_MS;
      const predicate = (event: AutomationEvent): boolean => {
        if (types !== undefined && types.length > 0 && !types.includes(event.type)) {
          return false;
        }
        if (runId !== undefined && event.runId !== runId) return false;
        return true;
      };
      return client.waitForEvent({
        taskId,
        predicate,
        timeoutMs,
        signal,
        ...(afterSeq === undefined ? {} : { afterSeq }),
        ...(runId === undefined ? {} : { runId }),
        ...(types === undefined || types.length === 0 ? {} : { types }),
      });
    },
  },
  {
    name: "violette_start_task",
    title: "Violette ADE start task (E2E control)",
    description:
      "Control profile only: start a product run in the required task through the existing command.task.start backend operation. Requires taskId, the adapter --profile e2e, and an E2E automation server.",
    profile: "control",
    automationMethod: "startTask",
    annotations: controlAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam("Task identifier that owns the run."),
        message: {
          type: "string",
          minLength: 1,
          maxLength: MAX_MESSAGE_LENGTH,
          description: "User message for the run.",
        },
        objective: {
          type: "string",
          minLength: 1,
          maxLength: MAX_MESSAGE_LENGTH,
          description: "Optional run objective; defaults to the message on the backend.",
        },
      },
      required: ["taskId", "message"],
      additionalProperties: false,
    },
    invoke: (client, params) => {
      const objective = optionalStringValue(params, "objective");
      return client.startTask({
        taskId: stringValue(params, "taskId"),
        message: stringValue(params, "message"),
        ...(objective === undefined ? {} : { objective }),
      });
    },
  },
  {
    name: "violette_cancel_run",
    title: "Violette ADE cancel run (E2E control)",
    description:
      "Control profile only: request cancellation of the current run in the required task through the existing command.run.cancel backend operation. Requires taskId, the adapter --profile e2e, and an E2E automation server.",
    profile: "control",
    automationMethod: "cancelRun",
    annotations: controlAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam("Task identifier whose run to cancel."),
        reason: {
          type: ["string", "null"],
          maxLength: MAX_REASON_LENGTH,
          description: "Optional cancellation reason.",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    invoke: (client, params) =>
      client.cancelRun({
        taskId: stringValue(params, "taskId"),
        reason: nullableStringValue(params, "reason"),
      }),
  },
  {
    name: "violette_decide_tool",
    title: "Violette ADE decide tool (E2E control)",
    description:
      "Control profile only: record approve/deny for an exact (toolCallId, proposalHash) in the required task through the existing command.tool.decide backend operation. This records a decision only and does not execute. Requires taskId, the adapter --profile e2e, and an E2E automation server.",
    profile: "control",
    automationMethod: "decideTool",
    annotations: controlAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam("Task identifier owning the tool call."),
        toolCallId: stringParam("Tool call identifier."),
        proposalHash: stringParam("Exact proposal hash for the tool call."),
        decision: {
          type: "string",
          enum: ["approve", "deny"],
          description: "Approval decision.",
        },
        reason: {
          type: ["string", "null"],
          maxLength: MAX_REASON_LENGTH,
          description: "Optional decision reason.",
        },
      },
      required: ["taskId", "toolCallId", "proposalHash", "decision"],
      additionalProperties: false,
    },
    invoke: (client, params) =>
      client.decideTool({
        taskId: stringValue(params, "taskId"),
        toolCallId: stringValue(params, "toolCallId"),
        proposalHash: stringValue(params, "proposalHash"),
        decision: stringValue(params, "decision") === "deny" ? "deny" : "approve",
        reason: nullableStringValue(params, "reason"),
      }),
  },
  {
    name: "violette_execute_tool",
    title: "Violette ADE execute tool (E2E control)",
    description:
      "Control profile only: execute an approved proposal exactly once in the required task through the existing command.tool.execute backend operation. Requires taskId, the adapter --profile e2e, and an E2E automation server.",
    profile: "control",
    automationMethod: "executeTool",
    annotations: controlAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam("Task identifier owning the tool call."),
        toolCallId: stringParam("Tool call identifier."),
        proposalHash: stringParam("Exact proposal hash for the tool call."),
      },
      required: ["taskId", "toolCallId", "proposalHash"],
      additionalProperties: false,
    },
    invoke: (client, params) =>
      client.executeTool({
        taskId: stringValue(params, "taskId"),
        toolCallId: stringValue(params, "toolCallId"),
        proposalHash: stringValue(params, "proposalHash"),
      }),
  },
  {
    name: "violette_reconcile_tool",
    title: "Violette ADE reconcile tool (E2E control)",
    description:
      "Control profile only: resolve an outcome_unknown tool in the required task through the existing command.tool.reconcile backend operation. Requires taskId, the adapter --profile e2e, and an E2E automation server.",
    profile: "control",
    automationMethod: "reconcileTool",
    annotations: controlAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam("Task identifier owning the tool call."),
        toolCallId: stringParam("Tool call identifier."),
        resolution: {
          type: "string",
          enum: ["applied", "not_applied"],
          description: "Observed outcome resolution.",
        },
        decisionId: stringParam("Reconciliation decision identifier."),
        note: {
          type: ["string", "null"],
          maxLength: MAX_REASON_LENGTH,
          description: "Optional reconciliation note.",
        },
      },
      required: ["taskId", "toolCallId", "resolution", "decisionId"],
      additionalProperties: false,
    },
    invoke: (client, params) =>
      client.reconcileTool({
        taskId: stringValue(params, "taskId"),
        toolCallId: stringValue(params, "toolCallId"),
        resolution:
          stringValue(params, "resolution") === "applied" ? "applied" : "not_applied",
        decisionId: stringValue(params, "decisionId"),
        note: nullableStringValue(params, "note"),
      }),
  },
  {
    name: "violette_restart_sidecar",
    title: "Violette ADE restart sidecar (E2E control)",
    description:
      "Control profile only: restart the real sidecar for the required task through the existing product backend lifecycle operation. Requires taskId, the adapter --profile e2e, and an E2E automation server.",
    profile: "control",
    automationMethod: "restartSidecar",
    annotations: controlAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdParam("Task identifier whose sidecar to restart."),
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    invoke: (client, params) =>
      client.restartSidecar({ taskId: stringValue(params, "taskId") }),
  },
];

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = TOOLS;

const TOOL_BY_NAME = new Map(TOOL_DEFINITIONS.map(tool => [tool.name, tool]));

export const READ_ONLY_TOOL_NAMES: readonly string[] = TOOL_DEFINITIONS.filter(
  tool => tool.profile === "read-only",
).map(tool => tool.name);

export const CONTROL_TOOL_NAMES: readonly string[] = TOOL_DEFINITIONS.filter(
  tool => tool.profile === "control",
).map(tool => tool.name);

export function findTool(name: string): ToolDefinition | undefined {
  return TOOL_BY_NAME.get(name);
}

export function toolsForProfile(
  profile: AutomationProfile,
  server: { profile: AutomationProfile; methods: readonly string[] } | null,
): ToolDefinition[] {
  const readOnly = TOOL_DEFINITIONS.filter(tool => tool.profile === "read-only");
  if (profile !== "e2e" || server === null || server.profile !== "e2e") {
    return readOnly;
  }
  const control = TOOL_DEFINITIONS.filter(
    tool =>
      tool.profile === "control" &&
      server.methods.includes(tool.automationMethod),
  );
  return [...readOnly, ...control];
}
