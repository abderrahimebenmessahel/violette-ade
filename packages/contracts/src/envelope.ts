import { canonicalJsonBytes } from "./canonical-json.ts";
import type { CommandPayloads, CommandType } from "./commands.ts";
import { isCommandType } from "./commands.ts";
import type { EventPayloads, EventType } from "./events.ts";
import { RUNTIME_SCOPED_EVENT_TYPES, isEventType } from "./events.ts";
import type { VioletteError } from "./errors.ts";
import { isSha256Hex, isSlugId, isUuid } from "./ids.ts";
import { CONTRACT_VERSION, isSupportedContractVersion } from "./version.ts";

/** Maximum canonical size of one durable event, in bytes. */
export const MAX_EVENT_BYTES = 256 * 1024;

export interface CanonRef {
  branchId: string;
  /** Equal to the envelope `seq` for every durable event. */
  rowIndex: number;
}

export interface CommandEnvelope<TType extends CommandType = CommandType> {
  schemaVersion: string;
  commandId: string;
  eventId: null;
  seq: null;
  projectId: string;
  taskId: string;
  /** null only for `command.task.start` (the runtime assigns the run). */
  runId: string | null;
  causationId: string | null;
  correlationId: string | null;
  timestamp: string;
  type: TType;
  canonRef: null;
  payload: CommandPayloads[TType];
}

export interface EventEnvelopeFields {
  schemaVersion: string;
  eventId: string;
  /** The command that caused this event, when applicable. */
  commandId: string | null;
  /** Durable position within the branch; assigned by the transport. */
  seq: number;
  projectId: string;
  /** null only for `runtime.*` events. */
  taskId: string | null;
  /** null only for `runtime.*` and pre-run `command.received` events. */
  runId: string | null;
  causationId: string | null;
  correlationId: string | null;
  timestamp: string;
  canonRef: CanonRef;
}

/**
 * A discriminated union of every durable event. Narrowing on `type` narrows
 * `payload`, which is why this is mapped over the event catalog rather than
 * declared as one interface with a union-typed payload.
 */
export type EventEnvelope<TType extends EventType = EventType> = {
  [K in TType]: EventEnvelopeFields & {
    type: K;
    payload: EventPayloads[K];
  };
}[TType];

export interface DurableEventDraftFields {
  schemaVersion: string;
  eventId: string;
  commandId: string | null;
  seq: null;
  projectId: string;
  taskId: string | null;
  runId: string | null;
  causationId: string | null;
  correlationId: string | null;
  timestamp: string;
  canonRef: null;
}

/** An event before the transport assigns `seq` and `canonRef`. */
export type DurableEventDraft<TType extends EventType = EventType> = {
  [K in TType]: DurableEventDraftFields & {
    type: K;
    payload: EventPayloads[K];
  };
}[TType];

export type AnyEnvelope = CommandEnvelope | EventEnvelope;

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function isValidTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    TIMESTAMP_PATTERN.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function issue(path: string, message: string): ValidationIssue {
  return { path, message };
}

function checkId(
  issues: ValidationIssue[],
  value: unknown,
  path: string,
  kind: "uuid" | "slug" | "hash",
  nullable = false,
): void {
  if (value === null && nullable) return;
  const ok =
    kind === "uuid" ? isUuid(value) : kind === "slug" ? isSlugId(value) : isSha256Hex(value);
  if (!ok) {
    issues.push(issue(path, `expected ${kind}${nullable ? " or null" : ""}`));
  }
}

function checkNullableUuid(issues: ValidationIssue[], value: unknown, path: string): void {
  if (value === null) return;
  if (!isUuid(value)) issues.push(issue(path, "expected uuid or null"));
}

function checkPayloadObject(issues: ValidationIssue[], value: unknown, path: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    issues.push(issue(path, "payload must be a JSON object"));
  }
}

/** Validates the parts of a command envelope that do not depend on payload schemas. */
export function validateCommandEnvelope(value: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, issues: [issue("$", "command envelope must be an object")] };
  }
  const envelope = value as Record<string, unknown>;

  if (!isSupportedContractVersion(envelope["schemaVersion"])) {
    issues.push(issue("schemaVersion", "unsupported contract version"));
  }
  checkId(issues, envelope["commandId"], "commandId", "uuid");
  if (envelope["eventId"] !== null) issues.push(issue("eventId", "must be null on commands"));
  if (envelope["seq"] !== null) issues.push(issue("seq", "must be null on commands"));
  if (envelope["canonRef"] !== null) {
    issues.push(issue("canonRef", "must be null on commands"));
  }

  checkId(issues, envelope["projectId"], "projectId", "slug");
  checkId(issues, envelope["taskId"], "taskId", "slug");
  checkId(issues, envelope["runId"], "runId", "slug", true);
  checkNullableUuid(issues, envelope["causationId"], "causationId");
  checkNullableUuid(issues, envelope["correlationId"], "correlationId");

  if (!isValidTimestamp(envelope["timestamp"])) {
    issues.push(issue("timestamp", "must be RFC3339 UTC with milliseconds"));
  }

  const type: unknown = envelope["type"];
  if (!isCommandType(type)) {
    issues.push(issue("type", "unknown command type"));
  } else if (envelope["runId"] === null && type !== "command.task.start") {
    issues.push(issue("runId", "only command.task.start may omit runId"));
  }

  checkPayloadObject(issues, envelope["payload"], "payload");

  return { ok: issues.length === 0, issues };
}

/** Validates the parts of an event envelope that do not depend on payload schemas. */
export function validateEventEnvelope(value: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, issues: [issue("$", "event envelope must be an object")] };
  }
  const envelope = value as Record<string, unknown>;

  if (!isSupportedContractVersion(envelope["schemaVersion"])) {
    issues.push(issue("schemaVersion", "unsupported contract version"));
  }
  checkId(issues, envelope["eventId"], "eventId", "uuid");
  checkNullableUuid(issues, envelope["commandId"], "commandId");
  checkId(issues, envelope["projectId"], "projectId", "slug");
  checkId(issues, envelope["taskId"], "taskId", "slug", true);
  checkId(issues, envelope["runId"], "runId", "slug", true);
  checkNullableUuid(issues, envelope["causationId"], "causationId");
  checkNullableUuid(issues, envelope["correlationId"], "correlationId");

  if (!isValidTimestamp(envelope["timestamp"])) {
    issues.push(issue("timestamp", "must be RFC3339 UTC with milliseconds"));
  }

  const seq: unknown = envelope["seq"];
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
    issues.push(issue("seq", "must be a non-negative safe integer"));
  }

  const type: unknown = envelope["type"];
  if (!isEventType(type)) {
    issues.push(issue("type", "unknown event type"));
  } else {
    const runtimeEvent = RUNTIME_SCOPED_EVENT_TYPES.has(type);
    if (!runtimeEvent && envelope["taskId"] === null) {
      issues.push(issue("taskId", "only runtime-scoped events may omit taskId"));
    }
    const taskStartCommand =
      (type === "command.received" || type === "command.completed") &&
      typeof envelope["payload"] === "object" &&
      envelope["payload"] !== null &&
      (envelope["payload"] as Record<string, unknown>)["commandType"] === "command.task.start";
    if (!runtimeEvent && !taskStartCommand && envelope["runId"] === null) {
      issues.push(
        issue(
          "runId",
          "event requires runId except runtime-scoped events and task-start command receipts",
        ),
      );
    }
  }

  const canonRef: unknown = envelope["canonRef"];
  if (typeof canonRef !== "object" || canonRef === null || Array.isArray(canonRef)) {
    issues.push(issue("canonRef", "durable events require canonRef"));
  } else {
    const ref = canonRef as Record<string, unknown>;
    checkId(issues, ref["branchId"], "canonRef.branchId", "slug");
    if (typeof ref["rowIndex"] !== "number" || !Number.isSafeInteger(ref["rowIndex"])) {
      issues.push(issue("canonRef.rowIndex", "must be an integer"));
    } else if (typeof seq === "number" && ref["rowIndex"] !== seq) {
      issues.push(issue("canonRef.rowIndex", "must equal seq"));
    }
  }

  checkPayloadObject(issues, envelope["payload"], "payload");

  if (issues.length === 0) {
    try {
      const bytes = canonicalJsonBytes(envelope).length;
      if (bytes > MAX_EVENT_BYTES) {
        issues.push(issue("$", `event is ${bytes} bytes; limit is ${MAX_EVENT_BYTES}`));
      }
    } catch (error) {
      issues.push(
        issue("$", `event is not canonical JSON: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  }

  return { ok: issues.length === 0, issues };
}

export function envelopeError(issues: ValidationIssue[]): VioletteError {
  return {
    code: "ENVELOPE_INVALID",
    message: "envelope failed contract validation",
    retryable: true,
    details: {
      issues: issues.map((entry) => ({ path: entry.path, message: entry.message })),
    },
  };
}

/**
 * Maps a rejected durable-event envelope to the specific code the contract
 * names (F12): SCHEMA_VERSION_UNSUPPORTED for a version mismatch,
 * EVENT_TOO_LARGE for the size cap, ENVELOPE_INVALID otherwise.
 */
export function eventEnvelopeError(value: unknown, issues: ValidationIssue[]): VioletteError {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const envelope = value as Record<string, unknown>;
    if (!isSupportedContractVersion(envelope["schemaVersion"])) {
      return {
        code: "SCHEMA_VERSION_UNSUPPORTED",
        message: "durable event carries an unsupported schemaVersion",
        retryable: true,
        details: { schemaVersion: String(envelope["schemaVersion"] ?? "missing") },
      };
    }
    try {
      const bytes = canonicalJsonBytes(envelope).length;
      if (bytes > MAX_EVENT_BYTES) {
        return {
          code: "EVENT_TOO_LARGE",
          message: `durable event is ${bytes} bytes; limit is ${MAX_EVENT_BYTES}`,
          retryable: false,
          details: { bytes, maxEventBytes: MAX_EVENT_BYTES },
        };
      }
    } catch {
      // canonicalization failure is reported as ENVELOPE_INVALID below
    }
  }
  return envelopeError(issues);
}

export function assertValidEventEnvelope(value: unknown): asserts value is EventEnvelope {
  const result = validateEventEnvelope(value);
  if (!result.ok) throw envelopeError(result.issues);
}

export function assertValidCommandEnvelope(value: unknown): asserts value is CommandEnvelope {
  const result = validateCommandEnvelope(value);
  if (!result.ok) throw envelopeError(result.issues);
}

/** Validates the tool-related hash fields carried by a tool event payload. */
export function validateOptionalHashes(payload: Record<string, unknown>): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const key of [
    "baseContentHash",
    "plannedPostContentHash",
    "postContentHash",
    "proposalHash",
    "preImageRef",
    "proposalRef",
  ]) {
    const value = payload[key];
    if (value !== undefined && value !== null && !isSha256Hex(value)) {
      issues.push(issue(key, "expected sha256 hex or null"));
    }
  }
  return issues;
}

/** Builds a command envelope with all required fields. Timestamps are explicit. */
export function buildCommandEnvelope<TType extends CommandType>(input: {
  type: TType;
  payload: CommandPayloads[TType];
  commandId: string;
  projectId: string;
  taskId: string;
  runId: string | null;
  timestamp: string;
  causationId?: string | null;
  correlationId?: string | null;
  schemaVersion?: string;
}): CommandEnvelope<TType> {
  return {
    schemaVersion: input.schemaVersion ?? CONTRACT_VERSION,
    commandId: input.commandId,
    eventId: null,
    seq: null,
    projectId: input.projectId,
    taskId: input.taskId,
    runId: input.runId,
    causationId: input.causationId ?? null,
    correlationId: input.correlationId ?? null,
    timestamp: input.timestamp,
    type: input.type,
    canonRef: null,
    payload: input.payload,
  };
}

/** Builds a durable event draft; the transport assigns seq and canonRef. */
export function buildEventDraft<TType extends EventType>(input: {
  type: TType;
  payload: EventPayloads[TType];
  eventId: string;
  projectId: string;
  taskId: string | null;
  runId: string | null;
  timestamp: string;
  commandId?: string | null;
  causationId?: string | null;
  correlationId?: string | null;
  schemaVersion?: string;
}): DurableEventDraft<TType> {
  return {
    schemaVersion: input.schemaVersion ?? CONTRACT_VERSION,
    eventId: input.eventId,
    commandId: input.commandId ?? null,
    seq: null,
    projectId: input.projectId,
    taskId: input.taskId,
    runId: input.runId,
    causationId: input.causationId ?? null,
    correlationId: input.correlationId ?? null,
    timestamp: input.timestamp,
    type: input.type,
    canonRef: null,
    payload: input.payload,
  };
}
