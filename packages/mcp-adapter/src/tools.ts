/**
 * Typed MCP tool catalog mapped one-to-one to canonical Automation API methods.
 *
 * Read-only tools map to the read-only diagnostics methods and are always
 * available. Control tools map only to existing gated control methods and are
 * exposed only when both the adapter and the Automation API server are in the
 * E2E profile. No tool re-implements framing, auth, sanitization, or event
 * waiting: every call goes through @novaade/automation-api.
 */
import type {
  AutomationClient,
  AutomationEvent,
  AutomationProfile,
} from "@novaade/automation-api";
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

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: "novaade_status",
    title: "Nova ADE status",
    description:
      "Get Nova ADE runtime, backend/sidecar PID, contract/protocol, provider summary, task counts, and active automation profile/methods. Read-only diagnostics.",
    profile: "read-only",
    automationMethod: "getStatus",
    annotations: readOnlyAnnotations(),
    inputSchema: NO_ARGS_SCHEMA,
    invoke: client => client.getStatus(),
  },
  {
    name: "novaade_provider_status",
    title: "Nova ADE provider status",
    description:
      "Get sanitized provider configuration status and runtime provider summary. Never returns SecretRef values, credentials, or URL credentials/query strings.",
    profile: "read-only",
    automationMethod: "getProviderStatus",
    annotations: readOnlyAnnotations(),
    inputSchema: NO_ARGS_SCHEMA,
    invoke: client => client.getProviderStatus(),
  },
  {
    name: "novaade_task",
    title: "Nova ADE task snapshot",
    description:
      "Get the sanitized task snapshot: runs, tool metadata, pending approvals, unresolved outcomes, and optional batch diagnostics. No raw events or file content.",
    profile: "read-only",
    automationMethod: "getTask",
    annotations: readOnlyAnnotations(),
    inputSchema: NO_ARGS_SCHEMA,
    invoke: client => client.getTask(),
  },
  {
    name: "novaade_run",
    title: "Nova ADE run detail",
    description:
      "Get sanitized detail for one run: state, provider turn summaries, tools, approvals, errors, and bounded sanitized events. Raw provider text and file content are omitted.",
    profile: "read-only",
    automationMethod: "getRun",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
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
    invoke: (client, params) => {
      const eventLimit = integerValue(params, "eventLimit");
      return client.getRun({
        runId: stringValue(params, "runId"),
        ...(eventLimit === undefined ? {} : { eventLimit }),
      });
    },
  },
  {
    name: "novaade_events",
    title: "Nova ADE durable events",
    description:
      "Page sanitized durable Canon events in ascending seq order after afterSeq. Supports a bounded limit and event type allowlist. Raw payload fields are never returned.",
    profile: "read-only",
    automationMethod: "listEvents",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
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
    invoke: (client, params) => {
      const afterSeq = integerValue(params, "afterSeq");
      const limit = integerValue(params, "limit");
      const types = stringArrayValue(params, "types");
      const runId = optionalStringValue(params, "runId");
      return client.listEvents({
        ...(afterSeq === undefined ? {} : { afterSeq }),
        ...(limit === undefined ? {} : { limit }),
        ...(types === undefined || types.length === 0 ? {} : { types }),
        ...(runId === undefined ? {} : { runId }),
      });
    },
  },
  {
    name: "novaade_errors",
    title: "Nova ADE recent errors",
    description:
      "Get recent sanitized error entries (provider/run/tool failures and unresolved outcomes) joined with provider/tool/batch metadata, newest first, plus runtime state.",
    profile: "read-only",
    automationMethod: "getRecentErrors",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_ERROR_LIMIT,
          description: "Maximum error entries to return (default 50, max 200).",
        },
      },
      additionalProperties: false,
    },
    invoke: (client, params) => {
      const limit = integerValue(params, "limit");
      return client.getRecentErrors(limit === undefined ? {} : { limit });
    },
  },
  {
    name: "novaade_processes",
    title: "Nova ADE runtime processes",
    description:
      "Get explicit backend PID and sidecar PID/state/liveness plus the observed process list. Read-only diagnostics.",
    profile: "read-only",
    automationMethod: "getRuntimeProcesses",
    annotations: readOnlyAnnotations(),
    inputSchema: NO_ARGS_SCHEMA,
    invoke: client => client.getRuntimeProcesses(),
  },
  {
    name: "novaade_review",
    title: "Nova ADE review document",
    description:
      "Get review metadata for a tool call. Content is metadata-only (before/after/diff text null) unless includeContent=true is explicitly set, which returns bounded (64 KiB per field) redacted content.",
    profile: "read-only",
    automationMethod: "getReview",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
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
    invoke: (client, params) =>
      client.getReview({
        toolCallId: stringValue(params, "toolCallId"),
        includeContent: booleanValue(params, "includeContent") === true,
      }),
  },
  {
    name: "novaade_wait_event",
    title: "Nova ADE wait for event",
    description:
      "Wait for the first matching durable event using a server-pushed subscription (no polling or fixed sleeps). Optional afterSeq defaults to the current task head; timeout defaults to 30000 ms and is bounded.",
    profile: "read-only",
    automationMethod: "waitForEvent",
    annotations: readOnlyAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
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
    name: "novaade_start_task",
    title: "Nova ADE start task (E2E control)",
    description:
      "Control profile only: start a product run through the existing command.task.start backend operation. Requires the adapter --profile e2e and an E2E automation server.",
    profile: "control",
    automationMethod: "startTask",
    annotations: controlAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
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
      required: ["message"],
      additionalProperties: false,
    },
    invoke: (client, params) => {
      const objective = optionalStringValue(params, "objective");
      return client.startTask({
        message: stringValue(params, "message"),
        ...(objective === undefined ? {} : { objective }),
      });
    },
  },
  {
    name: "novaade_cancel_run",
    title: "Nova ADE cancel run (E2E control)",
    description:
      "Control profile only: request cancellation of the current run through the existing command.run.cancel backend operation. Requires the adapter --profile e2e and an E2E automation server.",
    profile: "control",
    automationMethod: "cancelRun",
    annotations: controlAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        reason: {
          type: ["string", "null"],
          maxLength: MAX_REASON_LENGTH,
          description: "Optional cancellation reason.",
        },
      },
      additionalProperties: false,
    },
    invoke: (client, params) =>
      client.cancelRun({
        reason: nullableStringValue(params, "reason"),
      }),
  },
  {
    name: "novaade_decide_tool",
    title: "Nova ADE decide tool (E2E control)",
    description:
      "Control profile only: record approve/deny for an exact (toolCallId, proposalHash) through the existing command.tool.decide backend operation. This records a decision only and does not execute. Requires the adapter --profile e2e and an E2E automation server.",
    profile: "control",
    automationMethod: "decideTool",
    annotations: controlAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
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
      required: ["toolCallId", "proposalHash", "decision"],
      additionalProperties: false,
    },
    invoke: (client, params) =>
      client.decideTool({
        toolCallId: stringValue(params, "toolCallId"),
        proposalHash: stringValue(params, "proposalHash"),
        decision: stringValue(params, "decision") === "deny" ? "deny" : "approve",
        reason: nullableStringValue(params, "reason"),
      }),
  },
  {
    name: "novaade_execute_tool",
    title: "Nova ADE execute tool (E2E control)",
    description:
      "Control profile only: execute an approved proposal exactly once through the existing command.tool.execute backend operation. Requires the adapter --profile e2e and an E2E automation server.",
    profile: "control",
    automationMethod: "executeTool",
    annotations: controlAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
        toolCallId: stringParam("Tool call identifier."),
        proposalHash: stringParam("Exact proposal hash for the tool call."),
      },
      required: ["toolCallId", "proposalHash"],
      additionalProperties: false,
    },
    invoke: (client, params) =>
      client.executeTool({
        toolCallId: stringValue(params, "toolCallId"),
        proposalHash: stringValue(params, "proposalHash"),
      }),
  },
  {
    name: "novaade_reconcile_tool",
    title: "Nova ADE reconcile tool (E2E control)",
    description:
      "Control profile only: resolve an outcome_unknown tool through the existing command.tool.reconcile backend operation. Requires the adapter --profile e2e and an E2E automation server.",
    profile: "control",
    automationMethod: "reconcileTool",
    annotations: controlAnnotations(),
    inputSchema: {
      type: "object",
      properties: {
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
      required: ["toolCallId", "resolution", "decisionId"],
      additionalProperties: false,
    },
    invoke: (client, params) =>
      client.reconcileTool({
        toolCallId: stringValue(params, "toolCallId"),
        resolution:
          stringValue(params, "resolution") === "applied" ? "applied" : "not_applied",
        decisionId: stringValue(params, "decisionId"),
        note: nullableStringValue(params, "note"),
      }),
  },
  {
    name: "novaade_restart_sidecar",
    title: "Nova ADE restart sidecar (E2E control)",
    description:
      "Control profile only: restart the real sidecar through the existing product backend lifecycle operation. Requires the adapter --profile e2e and an E2E automation server.",
    profile: "control",
    automationMethod: "restartSidecar",
    annotations: controlAnnotations(),
    inputSchema: NO_ARGS_SCHEMA,
    invoke: client => client.restartSidecar(),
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
