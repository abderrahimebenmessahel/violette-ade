/**
 * Sanitization boundary for the Automation API.
 *
 * Everything that crosses the local IPC pipe is built here from allowlisted
 * fields. Raw provider response text, raw tool arguments, file content, API
 * keys, SecretRef values, authorization headers, and URL credentials/query
 * strings never enter a response. Error messages and other free text are
 * redacted and bounded.
 */
import {
  AUTOMATION_MAX_REVIEW_CONTENT_BYTES,
  isRecord,
  type AutomationApproval,
  type AutomationBatchCall,
  type AutomationBatchDiagnostic,
  type AutomationBatchRef,
  type AutomationControlOutcome,
  type AutomationError,
  type AutomationErrorEntry,
  type AutomationEvent,
  type AutomationProject,
  type AutomationProviderInfo,
  type AutomationProviderStatusResult,
  type AutomationProviderTurn,
  type AutomationReviewDiffMetadata,
  type AutomationReviewFileMetadata,
  type AutomationReviewResult,
  type AutomationRun,
  type AutomationTaskResult,
  type AutomationTool,
  type AutomationUnresolvedOutcome,
} from "./protocol.ts";

const REDACTED = "[REDACTED]";
const MAX_ERROR_MESSAGE = 2_048;
const MAX_TEXT_FIELD = 1_024;
const MAX_PATH_FIELD = 4_096;
const MAX_HASH_FIELD = 128;
const MAX_OBJECTIVE = 4_096;

export type SecretList = readonly string[];

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 12))}…[truncated]`;
}

/** Strip credentials/query/fragment from a URL-shaped value. */
export function sanitizeUrl(value: string, secrets: SecretList = []): string {
  const input = value.trim();
  if (input.length === 0) return "";
  try {
    const url = new URL(input);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return truncate(redactPlainPatterns(url.toString(), secrets), 2_048);
  } catch {
    const stripped = input
      .replace(/\/\/[^/@\s]+@/, "//")
      .replace(/[?#].*$/, "");
    return truncate(redactPlainPatterns(stripped, secrets), 2_048);
  }
}

function redactPlainPatterns(value: string, secrets: SecretList): string {
  let text = value;
  const sortedSecrets = [...secrets]
    .filter(secret => typeof secret === "string" && secret.length >= 8)
    .sort((left, right) => right.length - left.length);
  for (const secret of sortedSecrets) {
    text = text.split(secret).join(REDACTED);
  }
  text = text.replace(
    /\b(authorization|proxy-authorization)\b(\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s,;]+/gi,
    (_match, name: string, sep: string) => `${name}${sep}${REDACTED}`,
  );
  text = text.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, REDACTED);
  text = text.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd)\b(\s*[:=]\s*)(["']?)[^\s"'&;]+/gi,
    (_match, key: string, sep: string, quote: string) =>
      `${key}${sep}${quote}${REDACTED}`,
  );
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, REDACTED);
  return text;
}

/** Redact secrets, URL credentials/query strings, and bound the result. */
export function redactText(
  value: unknown,
  secrets: SecretList = [],
  maxLength: number = MAX_TEXT_FIELD,
): string {
  if (typeof value !== "string") return "";
  let text = value;
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, match => sanitizeUrl(match, secrets));
  text = redactPlainPatterns(text, secrets);
  return truncate(text, maxLength);
}

export function safeString(
  value: unknown,
  secrets: SecretList = [],
  maxLength: number = MAX_TEXT_FIELD,
): string | null {
  if (typeof value !== "string") return null;
  return redactText(value, secrets, maxLength);
}

export function safePath(value: unknown, secrets: SecretList = []): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return redactText(value, secrets, MAX_PATH_FIELD);
}

export function safeHash(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value)) return null;
  return value;
}

export function safeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function safeBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function safeStringArray(value: unknown, secrets: SecretList = [], maxItems = 64): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .slice(0, maxItems)
    .map(item => redactText(item, secrets, 256));
}

function safeTimestamp(value: unknown): string {
  if (typeof value === "string" && value.length > 0 && value.length <= 64) {
    return value;
  }
  return "";
}

// ---------------------------------------------------------------- errors

function errorDetailsRecord(error: unknown): Record<string, unknown> | null {
  if (!isRecord(error)) return null;
  const details = error["details"];
  return isRecord(details) ? details : null;
}

function safeDetailScalar(value: unknown, secrets: SecretList): string | number | boolean | null {
  if (typeof value === "string") return redactText(value, secrets, 256);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value;
  return null;
}

export function sanitizeError(error: unknown, secrets: SecretList = []): AutomationError {
  if (isRecord(error)) {
    const rawCode = error["code"];
    const code =
      typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(rawCode)
        ? rawCode
        : "INTERNAL_ERROR";
    const message =
      typeof error["message"] === "string" && error["message"].length > 0
        ? redactText(error["message"], secrets, MAX_ERROR_MESSAGE)
        : "automation error";
    const retryable = typeof error["retryable"] === "boolean" ? error["retryable"] : false;
    return { code, message, retryable };
  }
  if (error instanceof Error) {
    return {
      code: "INTERNAL_ERROR",
      message: redactText(error.message || "automation error", secrets, MAX_ERROR_MESSAGE),
      retryable: false,
    };
  }
  const message =
    typeof error === "string" && error.length > 0
      ? redactText(error, secrets, MAX_ERROR_MESSAGE)
      : "automation error";
  return { code: "INTERNAL_ERROR", message, retryable: false };
}

export interface ProviderErrorInfo {
  code: string;
  reason: string | null;
  status: number | null;
  batchId: string | null;
  batchIndex: number | null;
  batchCount: number | null;
  toolCallCount: number | null;
}

/** Extract only the allowlisted diagnostic scalars from a VioletteError. */
export function providerErrorInfo(error: unknown, secrets: SecretList = []): ProviderErrorInfo {
  const sanitized = sanitizeError(error, secrets);
  const details = errorDetailsRecord(error);
  const rawReason = details?.["reason"];
  const rawStatus = details?.["status"];
  const batch = details === null ? null : extractBatchRef(details);
  return {
    code: sanitized.code,
    reason: typeof rawReason === "string" ? redactText(rawReason, secrets, 256) : null,
    status: typeof rawStatus === "number" && Number.isFinite(rawStatus) ? rawStatus : null,
    batchId:
      typeof details?.["batchId"] === "string"
        ? safeHash(details["batchId"])
        : batch?.batchId ?? null,
    batchIndex: safeNumber(details?.["batchIndex"]) ?? batch?.batchIndex ?? null,
    batchCount: safeNumber(details?.["batchCount"]) ?? batch?.batchCount ?? null,
    toolCallCount: safeNumber(details?.["toolCallCount"]) ?? null,
  };
}

// -------------------------------------------------------------- batches

export function extractBatchRef(payload: unknown): AutomationBatchRef | null {
  if (!isRecord(payload)) return null;
  const nested = isRecord(payload["batch"]) ? payload["batch"] : null;
  const source = nested ?? payload;
  const batchIdRaw =
    source["batchId"] ?? source["id"] ?? payload["batchId"] ?? null;
  const batchIndexRaw =
    source["batchIndex"] ?? source["index"] ?? source["order"] ?? payload["batchIndex"] ?? null;
  const batchCountRaw =
    source["batchCount"] ??
    source["count"] ??
    source["callCount"] ??
    source["toolCallCount"] ??
    payload["batchCount"] ??
    payload["callCount"] ??
    null;
  const orderRaw = source["order"] ?? source["batchOrder"] ?? payload["order"] ?? null;
  const batchId = typeof batchIdRaw === "string" ? safeHash(batchIdRaw) : null;
  const batchIndex = depthNumber(batchIndexRaw);
  const batchCount = depthNumber(batchCountRaw);
  const toolCallCount =
    depthNumber(source["callCount"] ?? source["toolCallCount"] ?? payload["callCount"]) ?? null;
  const order = depthNumber(orderRaw);
  if (
    batchId === null &&
    batchIndex === null &&
    batchCount === null &&
    toolCallCount === null
  ) {
    return null;
  }
  return {
    batchId,
    batchIndex,
    batchCount,
    order,
    toolCallCount,
  };
}

function depthNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function sanitizeBatchDiagnostics(
  input: unknown,
  secrets: SecretList = [],
): AutomationBatchDiagnostic[] {
  if (!Array.isArray(input)) return [];
  const result: AutomationBatchDiagnostic[] = [];
  for (const item of input.slice(0, 128)) {
    if (!isRecord(item)) continue;
    const batchId = safeHash(item["batchId"]);
    const runId = safeHash(item["runId"]);
    if (batchId === null || runId === null) continue;
    const calls: AutomationBatchCall[] = [];
    if (Array.isArray(item["calls"])) {
      for (const call of item["calls"].slice(0, 64)) {
        if (!isRecord(call)) continue;
        const providerToolCallId = safeHash(call["providerToolCallId"]);
        if (providerToolCallId === null) continue;
        calls.push({
          order: safeNumber(call["order"]) ?? 0,
          providerToolCallId,
          toolName: redactText(call["toolName"], secrets, 32),
          argumentsHash: safeHash(call["argumentsHash"]) ?? "",
          argumentsBytes: safeNumber(call["argumentsBytes"]) ?? 0,
          runtimeToolCallId: safeHash(call["runtimeToolCallId"]),
          status: redactText(call["status"], secrets, 64),
          resultStatus:
            typeof call["resultStatus"] === "string"
              ? redactText(call["resultStatus"], secrets, 64)
              : null,
          errorCode:
            typeof call["errorCode"] === "string"
              ? redactText(call["errorCode"], secrets, 64)
              : null,
          errorReason:
            typeof call["errorReason"] === "string"
              ? redactText(call["errorReason"], secrets, 256)
              : null,
        });
      }
    }
    result.push({
      batchId,
      runId,
      providerId: redactText(item["providerId"], secrets, 128),
      model: redactText(item["model"], secrets, 128),
      iteration: safeNumber(item["iteration"]) ?? 0,
      requestHash: safeHash(item["requestHash"]),
      callCount: safeNumber(item["callCount"]) ?? calls.length,
      calls,
      status: redactText(item["status"], secrets, 64),
      failureCode:
        typeof item["failureCode"] === "string"
          ? redactText(item["failureCode"], secrets, 64)
          : null,
      failureReason:
        typeof item["failureReason"] === "string"
          ? redactText(item["failureReason"], secrets, 256)
          : null,
    });
  }
  return result;
}

// --------------------------------------------------------------- events

function sanitizeLeaseRecord(value: unknown, secrets: SecretList): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  return {
    ownerId: safeHash(value["ownerId"]),
    pid: safeNumber(value["pid"]),
    processCreationTime:
      typeof value["processCreationTime"] === "string"
        ? redactText(value["processCreationTime"], secrets, 64)
        : null,
    bootId: typeof value["bootId"] === "string" ? redactText(value["bootId"], secrets, 128) : null,
    fencingToken:
      typeof value["fencingToken"] === "string"
        ? redactText(value["fencingToken"], secrets, 128)
        : null,
    acquiredAt: safeTimestamp(value["acquiredAt"]),
  };
}

function sanitizeEventPayload(
  type: string,
  payload: unknown,
  secrets: SecretList,
): Record<string, unknown> {
  if (!isRecord(payload)) return {};
  switch (type) {
    case "runtime.started":
      return {
        runtimeId: safeHash(payload["runtimeId"]),
        contractVersion: safeString(payload["contractVersion"], secrets, 64),
        platform: safeString(payload["platform"], secrets, 32),
        nodeVersion: safeString(payload["nodeVersion"], secrets, 64),
        pid: safeNumber(payload["pid"]),
      };
    case "runtime.restarted":
      return {
        runtimeId: safeHash(payload["runtimeId"]),
        previousRuntimeId: safeHash(payload["previousRuntimeId"]),
        recoveredTools: safeNumber(payload["recoveredTools"]),
        unresolvedOutcomes: safeNumber(payload["unresolvedOutcomes"]),
      };
    case "user.message":
      return {
        textHash: safeHash(payload["textHash"]),
        bytes: safeNumber(payload["bytes"]),
      };
    case "run.started": {
      const policy = isRecord(payload["policy"]) ? payload["policy"] : {};
      return {
        objective: redactText(payload["objective"], secrets, MAX_OBJECTIVE),
        policy: {
          approvalMode: safeString(policy["approvalMode"], secrets, 64),
          maxOutputBytes: safeNumber(policy["maxOutputBytes"]),
          maxToolIterations: safeNumber(policy["maxToolIterations"]),
        },
      };
    }
    case "run.blocked":
      return {
        reason: safeString(payload["reason"], secrets, 128),
        toolCallIds: safeStringArray(payload["toolCallIds"], secrets),
      };
    case "run.unblocked":
      return { reconciledToolCallIds: safeStringArray(payload["reconciledToolCallIds"], secrets) };
    case "run.cancel_requested":
      return {
        requestedBy: safeString(payload["requestedBy"], secrets, 64),
        reason: safeString(payload["reason"], secrets, 512),
      };
    case "run.cancelled":
      return {
        reason: safeString(payload["reason"], secrets, 512),
        stage: safeString(payload["stage"], secrets, 64),
        framesEmitted: safeNumber(payload["framesEmitted"]),
      };
    case "run.completed":
      return { turnsCompleted: safeNumber(payload["turnsCompleted"]) };
    case "run.failed": {
      const error = sanitizeError(payload["error"], secrets);
      const info = providerErrorInfo(payload["error"], secrets);
      return {
        error,
        reason: info.reason,
        status: info.status,
        batchId: info.batchId,
        batchIndex: info.batchIndex,
        batchCount: info.batchCount,
        toolCallCount: info.toolCallCount,
      };
    }
    case "provider.started":
      return {
        providerId: safeString(payload["providerId"], secrets, 128),
        model: safeString(payload["model"], secrets, 128),
        requestHash: safeHash(payload["requestHash"]),
        promptBytes: safeNumber(payload["promptBytes"]),
        estimatedTokens: safeNumber(payload["estimatedTokens"]),
        messageCount: safeNumber(payload["messageCount"]),
        toolsProvided: safeNumber(payload["toolsProvided"]),
        iteration: safeNumber(payload["iteration"]),
      };
    case "provider.message_completed":
      return {
        providerId: safeString(payload["providerId"], secrets, 128),
        model: safeString(payload["model"], secrets, 128),
        requestHash: safeHash(payload["requestHash"]),
        messageHash: safeHash(payload["messageHash"]),
        textBytes: safeNumber(payload["textBytes"]),
        frameCount: safeNumber(payload["frameCount"]),
        finishReason: safeString(payload["finishReason"], secrets, 64),
        textOmitted: true,
      };
    case "provider.aborted":
      return {
        requestHash: safeHash(payload["requestHash"]),
        reason: safeString(payload["reason"], secrets, 128),
        framesEmitted: safeNumber(payload["framesEmitted"]),
      };
    case "provider.failed": {
      const error = sanitizeError(payload["error"], secrets);
      const info = providerErrorInfo(payload["error"], secrets);
      const details = errorDetailsRecord(payload["error"]);
      return {
        requestHash: safeHash(payload["requestHash"]),
        error,
        reason: info.reason,
        status: info.status,
        toolCallId: safeHash(payload["toolCallId"]) ?? safeHash(details?.["toolCallId"]),
        providerToolCallId:
          safeHash(payload["providerToolCallId"]) ??
          safeHash(details?.["providerToolCallId"]),
        toolName:
          safeString(payload["toolName"], secrets, 32) ??
          safeString(details?.["toolName"], secrets, 32),
        batchId: info.batchId,
        batchIndex: info.batchIndex,
        batchCount: info.batchCount,
        toolCallCount: info.toolCallCount,
      };
    }
    case "session.summary_appended":
      return {
        summaryHash: safeHash(payload["summaryHash"]),
        bytes: safeNumber(payload["bytes"]),
        summaryOmitted: true,
      };
    case "tool.proposed":
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        providerToolCallId: safeHash(payload["providerToolCallId"]),
        origin: safeString(payload["origin"], secrets, 32),
        toolName: safeString(payload["toolName"], secrets, 32),
        proposalHash: safeHash(payload["proposalHash"]),
        proposalRef: safeHash(payload["proposalRef"]),
        targetPath: safePath(payload["targetPath"], secrets),
        baseContentHash: safeHash(payload["baseContentHash"]),
        argumentsHash: safeHash(payload["argumentsHash"]),
        argumentsBytes: safeNumber(payload["argumentsBytes"]),
        argumentsOmitted: true,
      };
    case "tool.approval_requested":
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        proposalHash: safeHash(payload["proposalHash"]),
        summary: safeString(payload["summary"], secrets, 512),
        expiresAt: null,
      };
    case "tool.approved":
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        proposalHash: safeHash(payload["proposalHash"]),
        approvalId: safeHash(payload["approvalId"]),
        approvedBy: safeString(payload["approvedBy"], secrets, 32),
      };
    case "tool.denied":
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        proposalHash: safeHash(payload["proposalHash"]),
        deniedBy: safeString(payload["deniedBy"], secrets, 32),
        reason: safeString(payload["reason"], secrets, 512),
      };
    case "tool.cancelled":
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        stage: safeString(payload["stage"], secrets, 32),
      };
    case "tool.aborted":
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        reason: safeString(payload["reason"], secrets, 128),
      };
    case "tool.started":
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        commandId: safeHash(payload["commandId"]),
        toolName: safeString(payload["toolName"], secrets, 32),
        proposalHash: safeHash(payload["proposalHash"]),
        targetPath: safePath(payload["targetPath"], secrets),
        baseContentHash: safeHash(payload["baseContentHash"]),
        plannedPostContentHash: safeHash(payload["plannedPostContentHash"]),
        preImageRef: safeHash(payload["preImageRef"]),
        tempFileName: safeHash(payload["tempFileName"]),
        raceDoctrine: safeString(payload["raceDoctrine"], secrets, 256),
      };
    case "tool.finished": {
      const result = isRecord(payload["result"]) ? payload["result"] : null;
      const read = isRecord(payload["read"]) ? payload["read"] : null;
      const patch = isRecord(payload["patch"]) ? payload["patch"] : null;
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        commandId: safeHash(payload["commandId"]),
        toolName: safeString(payload["toolName"], secrets, 32),
        proposalHash: safeHash(payload["proposalHash"]),
        targetPath: safePath(payload["targetPath"], secrets),
        postContentHash: safeHash(payload["postContentHash"]),
        result:
          result === null
            ? null
            : {
                ref: safeHash(result["ref"]),
                bytes: safeNumber(result["bytes"]),
                hash: safeHash(result["hash"]),
              },
        read:
          read === null
            ? null
            : {
                offset: safeNumber(read["offset"]),
                totalBytes: safeNumber(read["totalBytes"]),
                returnedBytes: safeNumber(read["returnedBytes"]),
                truncated: safeBoolean(read["truncated"]),
                nextOffset: safeNumber(read["nextOffset"]),
              },
        patch:
          patch === null
            ? null
            : {
                hash: safeHash(patch["hash"]),
                bytes: safeNumber(patch["bytes"]),
                addedLines: safeNumber(patch["addedLines"]),
                removedLines: safeNumber(patch["removedLines"]),
              },
        directorySync: safeString(payload["directorySync"], secrets, 64),
        verification: safeString(payload["verification"], secrets, 64),
      };
    }
    case "tool.failed":
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        commandId: safeHash(payload["commandId"]),
        toolName: safeString(payload["toolName"], secrets, 32),
        proposalHash: safeHash(payload["proposalHash"]),
        error: sanitizeError(payload["error"], secrets),
        sideEffectPossible: safeBoolean(payload["sideEffectPossible"]),
        stage: safeString(payload["stage"], secrets, 64),
      };
    case "tool.outcome_unknown": {
      const evidence = isRecord(payload["evidence"]) ? payload["evidence"] : {};
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        commandId: safeHash(payload["commandId"]),
        proposalHash: safeHash(payload["proposalHash"]),
        reason: safeString(payload["reason"], secrets, 128),
        evidence: {
          targetPath: safePath(evidence["targetPath"], secrets),
          baseContentHash: safeHash(evidence["baseContentHash"]),
          plannedPostContentHash: safeHash(evidence["plannedPostContentHash"]),
          observedContentHash: safeHash(evidence["observedContentHash"]),
          tempPresent: safeBoolean(evidence["tempPresent"]),
          preImageRef: safeHash(evidence["preImageRef"]),
        },
      };
    }
    case "tool.reconciled": {
      const evidence = isRecord(payload["evidence"]) ? payload["evidence"] : {};
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        mode: safeString(payload["mode"], secrets, 64),
        resolution: safeString(payload["resolution"], secrets, 64),
        decidedBy: safeString(payload["decidedBy"], secrets, 64),
        decisionId: safeHash(payload["decisionId"]),
        evidence: {
          targetPath: safePath(evidence["targetPath"], secrets),
          baseContentHash: safeHash(evidence["baseContentHash"]),
          plannedPostContentHash: safeHash(evidence["plannedPostContentHash"]),
          observedContentHash: safeHash(evidence["observedContentHash"]),
          tempPresent: safeBoolean(evidence["tempPresent"]),
          preImageRef: safeHash(evidence["preImageRef"]),
        },
      };
    }
    case "tool.result_projected":
      return {
        toolCallId: safeHash(payload["toolCallId"]),
        providerToolCallId: safeHash(payload["providerToolCallId"]),
        toolName: safeString(payload["toolName"], secrets, 32),
        status: safeString(payload["status"], secrets, 64),
        originalHash: safeHash(payload["originalHash"]),
        projectionHash: safeHash(payload["projectionHash"]),
        originalBytes: safeNumber(payload["originalBytes"]),
        projectionBytes: safeNumber(payload["projectionBytes"]),
        truncated: safeBoolean(payload["truncated"]),
        redactions: safeStringArray(payload["redactions"], secrets),
        summaryOmitted: true,
      };
    case "command.received":
      return {
        commandId: safeHash(payload["commandId"]),
        commandType: safeString(payload["commandType"], secrets, 64),
        toolCallId: safeHash(payload["toolCallId"]),
      };
    case "command.completed":
      return {
        commandId: safeHash(payload["commandId"]),
        commandType: safeString(payload["commandType"], secrets, 64),
        outcome: safeString(payload["outcome"], secrets, 32),
      };
    case "canon.repaired":
      return {
        decisionId: safeHash(payload["decisionId"]),
        originalFileDigest: safeHash(payload["originalFileDigest"]),
        lastValidRowIndex: safeNumber(payload["lastValidRowIndex"]),
        discardedSuffixBytes: safeNumber(payload["discardedSuffixBytes"]),
        discardedSuffixDigest: safeHash(payload["discardedSuffixDigest"]),
        quarantineFile: safePath(payload["quarantineFile"], secrets),
        repairedFrameCount: safeNumber(payload["repairedFrameCount"]),
      };
    case "canon.lease_broken":
      return {
        decisionId: safeHash(payload["decisionId"]),
        previous: sanitizeLeaseRecord(payload["previous"], secrets),
        newOwnerId: safeHash(payload["newOwnerId"]),
        newFencingToken:
          typeof payload["newFencingToken"] === "string"
            ? redactText(payload["newFencingToken"], secrets, 128)
            : null,
        reason: safeString(payload["reason"], secrets, 128),
      };
    default:
      // Unknown/future event types never leak raw payload fields.
      return {};
  }
}

export function sanitizeEvent(raw: unknown, secrets: SecretList = []): AutomationEvent {
  if (!isRecord(raw)) {
    throw new Error("event envelope is not an object");
  }
  const seq = typeof raw["seq"] === "number" ? raw["seq"] : -1;
  const type = typeof raw["type"] === "string" ? raw["type"] : "unknown";
  const canonRef = isRecord(raw["canonRef"]) ? raw["canonRef"] : {};
  const payload = sanitizeEventPayload(type, raw["payload"], secrets);
  const batch = extractBatchRef(raw["payload"]);
  if (batch !== null) payload["batch"] = batch;
  return {
    seq,
    eventId: typeof raw["eventId"] === "string" ? raw["eventId"] : "",
    type,
    schemaVersion: typeof raw["schemaVersion"] === "string" ? raw["schemaVersion"] : "",
    projectId: typeof raw["projectId"] === "string" ? raw["projectId"] : "",
    taskId: typeof raw["taskId"] === "string" ? raw["taskId"] : null,
    runId: typeof raw["runId"] === "string" ? raw["runId"] : null,
    commandId: typeof raw["commandId"] === "string" ? raw["commandId"] : null,
    causationId: typeof raw["causationId"] === "string" ? raw["causationId"] : null,
    correlationId: typeof raw["correlationId"] === "string" ? raw["correlationId"] : null,
    timestamp: safeTimestamp(raw["timestamp"]),
    canonRef: {
      branchId: typeof canonRef["branchId"] === "string" ? canonRef["branchId"] : "",
      rowIndex: typeof canonRef["rowIndex"] === "number" ? canonRef["rowIndex"] : seq,
    },
    payload,
  };
}

// --------------------------------------------------------- error entries

interface EventLookups {
  providerStarted: Map<string, Record<string, unknown>[]>;
  toolProposed: Map<string, Record<string, unknown>>;
}

function buildLookups(rawEvents: readonly unknown[]): EventLookups {
  const providerStarted = new Map<string, Record<string, unknown>[]>();
  const toolProposed = new Map<string, Record<string, unknown>>();
  for (const raw of rawEvents) {
    if (!isRecord(raw)) continue;
    const type = raw["type"];
    const payload = isRecord(raw["payload"]) ? raw["payload"] : null;
    if (payload === null) continue;
    const runId = typeof raw["runId"] === "string" ? raw["runId"] : null;
    if (type === "provider.started" && runId !== null) {
      const list = providerStarted.get(runId) ?? [];
      list.push(payload);
      providerStarted.set(runId, list);
    } else if (type === "tool.proposed") {
      const toolCallId = payload["toolCallId"];
      if (typeof toolCallId === "string") toolProposed.set(toolCallId, payload);
    }
  }
  return { providerStarted, toolProposed };
}

function lookupProviderTurn(
  lookups: EventLookups,
  runId: string | null,
  requestHash: string | null,
): Record<string, unknown> | null {
  if (runId === null) return null;
  const turns = lookups.providerStarted.get(runId);
  if (turns === undefined || turns.length === 0) return null;
  if (requestHash !== null) {
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index];
      if (turn?.["requestHash"] === requestHash) return turn ?? null;
    }
  }
  return turns[turns.length - 1] ?? null;
}

/**
 * Extract sanitized error entries from raw durable events, newest first.
 * Covers provider failures, run failures, tool failures, and unresolved tool
 * outcomes. Provider/tool/batch identifiers are joined from earlier events.
 */
export function sanitizeErrorEntries(
  rawEvents: readonly unknown[],
  secrets: SecretList = [],
): AutomationErrorEntry[] {
  const lookups = buildLookups(rawEvents);
  const entries: AutomationErrorEntry[] = [];
  for (const raw of rawEvents) {
    if (!isRecord(raw)) continue;
    const type = raw["type"];
    if (
      type !== "provider.failed" &&
      type !== "run.failed" &&
      type !== "tool.failed" &&
      type !== "tool.outcome_unknown"
    ) {
      continue;
    }
    const payload = isRecord(raw["payload"]) ? raw["payload"] : {};
    const seq = typeof raw["seq"] === "number" ? raw["seq"] : -1;
    const runId = typeof raw["runId"] === "string" ? raw["runId"] : null;
    const error =
      type === "tool.outcome_unknown"
        ? {
            code: "TOOL_OUTCOME_UNKNOWN",
            message: "tool outcome is unknown and requires reconciliation",
            retryable: false,
          }
        : sanitizeError(payload["error"], secrets);
    const info = providerErrorInfo(payload["error"], secrets);
    const requestHash = safeHash(payload["requestHash"]);
    const turn =
      type === "provider.failed" || type === "run.failed"
        ? lookupProviderTurn(lookups, runId, requestHash)
        : null;
    const errorDetails = errorDetailsRecord(payload["error"]);
    const rawToolCallId =
      typeof payload["toolCallId"] === "string"
        ? payload["toolCallId"]
        : typeof errorDetails?.["toolCallId"] === "string"
          ? errorDetails["toolCallId"]
          : null;
    const proposal = rawToolCallId === null ? null : lookups.toolProposed.get(rawToolCallId) ?? null;
    const providerToolCallId =
      safeHash(payload["providerToolCallId"]) ??
      safeHash(errorDetails?.["providerToolCallId"]) ??
      (proposal === null ? null : safeHash(proposal["providerToolCallId"]));
    const toolName =
      safeString(payload["toolName"], secrets, 32) ??
      safeString(errorDetails?.["toolName"], secrets, 32) ??
      (proposal === null ? null : safeString(proposal["toolName"], secrets, 32));
    const fromProposal =
      proposal === null
        ? null
        : extractBatchRef({
            ...proposal,
            ...(info.batchId === null ? {} : { batchId: info.batchId }),
            ...(info.batchIndex === null ? {} : { batchIndex: info.batchIndex }),
            ...(info.batchCount === null ? {} : { batchCount: info.batchCount }),
            ...(info.toolCallCount === null ? {} : { toolCallCount: info.toolCallCount }),
          });
    const fromError =
      info.batchId !== null ||
      info.batchIndex !== null ||
      info.batchCount !== null ||
      info.toolCallCount !== null
        ? {
            batchId: info.batchId,
            batchIndex: info.batchIndex,
            batchCount: info.batchCount,
            order: info.batchIndex,
            toolCallCount: info.toolCallCount,
          }
        : null;
    const batch = extractBatchRef(payload) ?? fromProposal ?? fromError;
    entries.push({
      source: "event",
      seq,
      eventId: typeof raw["eventId"] === "string" ? raw["eventId"] : "",
      type: typeof type === "string" ? type : "unknown",
      timestamp: safeTimestamp(raw["timestamp"]),
      runId,
      taskId: typeof raw["taskId"] === "string" ? raw["taskId"] : null,
      error,
      provider:
        turn !== null || requestHash !== null || info.reason !== null
          ? {
              providerId:
                turn === null ? null : safeString(turn["providerId"], secrets, 128),
              model: turn === null ? null : safeString(turn["model"], secrets, 128),
              requestHash:
                requestHash ??
                (turn === null ? null : safeHash(turn["requestHash"])),
              iteration: turn === null ? null : safeNumber(turn["iteration"]),
            }
          : null,
      providerError:
        type === "provider.failed" || type === "run.failed"
          ? { code: error.code, reason: info.reason, status: info.status }
          : null,
      tool:
        rawToolCallId === null
          ? null
          : {
              toolCallId: safeHash(rawToolCallId) ?? "",
              providerToolCallId,
              toolName,
            },
      batch,
    });
  }
  entries.sort((left, right) => right.seq - left.seq);
  return entries;
}

export function buildProviderTurns(
  rawEvents: readonly unknown[],
  runId: string,
  secrets: SecretList = [],
): AutomationProviderTurn[] {
  const turns: AutomationProviderTurn[] = [];
  const byKey = new Map<string, AutomationProviderTurn>();
  for (const raw of rawEvents) {
    if (!isRecord(raw)) continue;
    if (raw["runId"] !== runId) continue;
    const type = raw["type"];
    const payload = isRecord(raw["payload"]) ? raw["payload"] : {};
    const requestHash = safeHash(payload["requestHash"]);
    const iteration = safeNumber(payload["iteration"]) ?? turns.length;
    const key = requestHash ?? `iteration:${iteration}`;
    if (type === "provider.started") {
      const turn: AutomationProviderTurn = {
        iteration,
        providerId: safeString(payload["providerId"], secrets, 128),
        model: safeString(payload["model"], secrets, 128),
        requestHash,
        status: "started",
        messageHash: null,
        textBytes: null,
        frameCount: null,
        finishReason: null,
        error: null,
        providerErrorReason: null,
        batch: extractBatchRef(payload),
      };
      turns.push(turn);
      byKey.set(key, turn);
      continue;
    }
    if (
      type !== "provider.message_completed" &&
      type !== "provider.failed" &&
      type !== "provider.aborted"
    ) {
      continue;
    }
    let turn = byKey.get(key) ?? null;
    if (turn === null) {
      // Errors can arrive without a preceding started event in a filtered view.
      turn = turns.length > 0 ? (turns[turns.length - 1] ?? null) : null;
    }
    if (turn === null) {
      turn = {
        iteration,
        providerId: safeString(payload["providerId"], secrets, 128),
        model: safeString(payload["model"], secrets, 128),
        requestHash,
        status: "started",
        messageHash: null,
        textBytes: null,
        frameCount: null,
        finishReason: null,
        error: null,
        providerErrorReason: null,
        batch: extractBatchRef(payload),
      };
      turns.push(turn);
      byKey.set(key, turn);
    }
    if (type === "provider.message_completed") {
      turn.status = "completed";
      turn.messageHash = safeHash(payload["messageHash"]);
      turn.textBytes = safeNumber(payload["textBytes"]);
      turn.frameCount = safeNumber(payload["frameCount"]);
      turn.finishReason = safeString(payload["finishReason"], secrets, 64);
    } else if (type === "provider.failed") {
      const info = providerErrorInfo(payload["error"], secrets);
      turn.status = "failed";
      turn.error = sanitizeError(payload["error"], secrets);
      turn.providerErrorReason = info.reason;
      if (info.batchId !== null || info.batchCount !== null) {
        turn.batch = {
          batchId: info.batchId,
          batchIndex: info.batchIndex,
          batchCount: info.batchCount,
          order: info.batchIndex,
          toolCallCount: info.toolCallCount,
        };
      }
    } else {
      turn.status = "aborted";
    }
  }
  return turns;
}

// ---------------------------------------------------------- task / run

export function sanitizeProject(
  raw: unknown,
  secrets: SecretList = [],
): AutomationProject | null {
  if (!isRecord(raw)) return null;
  const root = safePath(raw["root"], secrets);
  if (root === null) return null;
  return {
    root,
    projectId: safeString(raw["projectId"], secrets, 128) ?? "",
    taskId: safeString(raw["taskId"], secrets, 128) ?? "",
    branchId: safeString(raw["branchId"], secrets, 128) ?? "",
    displayName: safeString(raw["displayName"], secrets, 256) ?? "",
  };
}

export function sanitizeProviderInfo(raw: unknown): AutomationProviderInfo {
  if (!isRecord(raw) || raw["configured"] !== true) {
    return { configured: false, providerId: null, model: null, transport: null };
  }
  const transport = raw["transport"];
  return {
    configured: true,
    providerId: typeof raw["providerId"] === "string" ? raw["providerId"] : null,
    model: typeof raw["model"] === "string" ? raw["model"] : null,
    transport: transport === "fake" || transport === "http" ? transport : null,
  };
}

export function sanitizeRun(raw: unknown, secrets: SecretList = []): AutomationRun | null {
  if (!isRecord(raw)) return null;
  const runId = safeString(raw["runId"], secrets, 128);
  if (runId === null) return null;
  return {
    runId,
    objective: redactText(raw["objective"], secrets, MAX_OBJECTIVE),
    startedAt: safeTimestamp(raw["startedAt"]),
    phase: safeString(raw["phase"], secrets, 64) ?? "unknown",
    turnsCompleted: safeNumber(raw["turnsCompleted"]),
    cancelStage: safeString(raw["cancelStage"], secrets, 64),
    error: raw["error"] === null || raw["error"] === undefined
      ? null
      : sanitizeError(raw["error"], secrets),
    lastSeq: safeNumber(raw["lastSeq"]) ?? -1,
  };
}

export function sanitizeTool(
  raw: unknown,
  secrets: SecretList = [],
  batch: AutomationBatchRef | null = null,
): AutomationTool | null {
  if (!isRecord(raw)) return null;
  const toolCallId = safeString(raw["toolCallId"], secrets, 128);
  if (toolCallId === null) return null;
  const projectionRaw = isRecord(raw["projection"]) ? raw["projection"] : null;
  const reconciledRaw = isRecord(raw["reconciled"]) ? raw["reconciled"] : null;
  const unknownEvidence = isRecord(raw["unknownEvidence"]) ? raw["unknownEvidence"] : null;
  return {
    toolCallId,
    providerToolCallId: safeHash(raw["providerToolCallId"]),
    runId: safeString(raw["runId"], secrets, 128) ?? "",
    toolName: safeString(raw["toolName"], secrets, 32) ?? "unknown",
    targetPath: safePath(raw["targetPath"], secrets) ?? "",
    phase: safeString(raw["phase"], secrets, 64) ?? "unknown",
    proposalHash: safeHash(raw["proposalHash"]) ?? "",
    baseContentHash: safeHash(raw["baseContentHash"]),
    approvedBy: safeString(raw["approvedBy"], secrets, 32),
    approvalId: safeHash(raw["approvalId"]),
    postContentHash: safeHash(raw["postContentHash"]),
    preImageRef: safeHash(raw["preImageRef"]),
    directorySync: safeString(raw["directorySync"], secrets, 64),
    verification: safeString(raw["verification"], secrets, 64),
    sideEffectPossible: safeBoolean(raw["sideEffectPossible"]),
    stage: safeString(raw["stage"], secrets, 64),
    summary: safeString(raw["summary"], secrets, 512),
    error: raw["error"] === null || raw["error"] === undefined
      ? null
      : sanitizeError(raw["error"], secrets),
    outcomeUnknownReason: safeString(raw["unknownReason"], secrets, 128),
    reconciliation:
      reconciledRaw === null
        ? null
        : {
            mode: safeString(reconciledRaw["mode"], secrets, 64) ?? "",
            resolution: safeString(reconciledRaw["resolution"], secrets, 64) ?? "",
            decidedBy: safeString(reconciledRaw["decidedBy"], secrets, 64) ?? "",
            decisionId: safeHash(reconciledRaw["decisionId"]),
          },
    projection:
      projectionRaw === null
        ? null
        : {
            status: safeString(projectionRaw["status"], secrets, 64) ?? "",
            originalHash: safeHash(projectionRaw["originalHash"]) ?? "",
            projectionHash: safeHash(projectionRaw["projectionHash"]) ?? "",
            originalBytes: safeNumber(projectionRaw["originalBytes"]) ?? 0,
            projectionBytes: safeNumber(projectionRaw["projectionBytes"]) ?? 0,
            truncated: projectionRaw["truncated"] === true,
            redactions: safeStringArray(projectionRaw["redactions"], secrets),
          },
    batch:
      batch ??
      extractBatchRef(raw) ??
      extractBatchRef(unknownEvidence ?? {}) ??
      null,
  };
}

export function sanitizeApproval(
  raw: unknown,
  secrets: SecretList = [],
): AutomationApproval | null {
  if (!isRecord(raw)) return null;
  const toolCallId = safeString(raw["toolCallId"], secrets, 128);
  if (toolCallId === null) return null;
  return {
    toolCallId,
    runId: safeString(raw["runId"], secrets, 128) ?? "",
    proposalHash: safeHash(raw["proposalHash"]) ?? "",
    summary: safeString(raw["summary"], secrets, 512) ?? "",
    targetPath: safePath(raw["targetPath"], secrets) ?? "",
    toolName: safeString(raw["toolName"], secrets, 32) ?? "unknown",
    baseContentHash: safeHash(raw["baseContentHash"]),
    expiresAt: null,
    requestedSeq: safeNumber(raw["requestedSeq"]) ?? -1,
  };
}

export function sanitizeUnresolvedOutcome(
  raw: unknown,
  secrets: SecretList = [],
): AutomationUnresolvedOutcome | null {
  if (!isRecord(raw)) return null;
  const toolCallId = safeString(raw["toolCallId"], secrets, 128);
  if (toolCallId === null) return null;
  const evidence = isRecord(raw["evidence"]) ? raw["evidence"] : {};
  return {
    toolCallId,
    runId: safeString(raw["runId"], secrets, 128) ?? "",
    proposalHash: safeHash(raw["proposalHash"]) ?? "",
    reason: safeString(raw["reason"], secrets, 128) ?? "",
    unknownSeq: safeNumber(raw["unknownSeq"]) ?? -1,
    targetPath: safePath(evidence["targetPath"], secrets),
    baseContentHash: safeHash(evidence["baseContentHash"]),
    plannedPostContentHash: safeHash(evidence["plannedPostContentHash"]),
    observedContentHash: safeHash(evidence["observedContentHash"]),
    tempPresent: safeBoolean(evidence["tempPresent"]),
    preImageRef: safeHash(evidence["preImageRef"]),
  };
}

export function toolBatchMap(
  rawEvents: readonly unknown[],
): Map<string, AutomationBatchRef> {
  const map = new Map<string, AutomationBatchRef>();
  for (const raw of rawEvents) {
    if (!isRecord(raw)) continue;
    const payload = isRecord(raw["payload"]) ? raw["payload"] : null;
    if (payload === null) continue;
    const toolCallId = payload["toolCallId"];
    if (typeof toolCallId !== "string") continue;
    const batch = extractBatchRef(payload);
    if (batch !== null) map.set(toolCallId, batch);
  }
  return map;
}

export function sanitizeTaskSnapshot(
  raw: unknown,
  secrets: SecretList = [],
): NonNullable<AutomationTaskResult["task"]> | null {
  if (!isRecord(raw)) return null;
  const rawEvents = Array.isArray(raw["events"]) ? raw["events"] : [];
  const batches = toolBatchMap(rawEvents);
  const runs: AutomationRun[] = [];
  if (Array.isArray(raw["runs"])) {
    for (const run of raw["runs"]) {
      const sanitized = sanitizeRun(run, secrets);
      if (sanitized !== null) runs.push(sanitized);
    }
  }
  const tools: AutomationTool[] = [];
  if (isRecord(raw["tools"])) {
    for (const [toolCallId, tool] of Object.entries(raw["tools"])) {
      const sanitized = sanitizeTool(
        isRecord(tool) && typeof tool["toolCallId"] !== "string"
          ? { ...tool, toolCallId }
          : tool,
        secrets,
        batches.get(toolCallId) ?? null,
      );
      if (sanitized !== null) tools.push(sanitized);
    }
  }
  const pendingApprovals: AutomationApproval[] = [];
  if (Array.isArray(raw["pendingApprovals"])) {
    for (const approval of raw["pendingApprovals"]) {
      const sanitized = sanitizeApproval(approval, secrets);
      if (sanitized !== null) pendingApprovals.push(sanitized);
    }
  }
  const unresolvedOutcomes: AutomationUnresolvedOutcome[] = [];
  if (Array.isArray(raw["unresolvedOutcomes"])) {
    for (const outcome of raw["unresolvedOutcomes"]) {
      const sanitized = sanitizeUnresolvedOutcome(outcome, secrets);
      if (sanitized !== null) unresolvedOutcomes.push(sanitized);
    }
  }
  const runtimeRaw = isRecord(raw["runtime"]) ? raw["runtime"] : {};
  return {
    contractVersion: safeString(raw["contractVersion"], secrets, 64) ?? "",
    projectId: safeString(raw["projectId"], secrets, 128) ?? "",
    taskId: safeString(raw["taskId"], secrets, 128) ?? "",
    lastSeq: safeNumber(raw["lastSeq"]) ?? -1,
    currentRunId: safeString(raw["currentRunId"], secrets, 128),
    runs,
    tools,
    pendingApprovals,
    unresolvedOutcomes,
    runtime: {
      runtimeId: safeHash(runtimeRaw["runtimeId"]),
      previousRuntimeId: safeHash(runtimeRaw["previousRuntimeId"]),
      restarted: runtimeRaw["restarted"] === true,
      recoveredTools: safeNumber(runtimeRaw["recoveredTools"]) ?? 0,
      unresolvedOutcomes: safeNumber(runtimeRaw["unresolvedOutcomes"]) ?? 0,
      platform: safeString(runtimeRaw["platform"], secrets, 32),
      nodeVersion: safeString(runtimeRaw["nodeVersion"], secrets, 64),
      pid: safeNumber(runtimeRaw["pid"]),
    },
    duplicatesIgnored: safeNumber(raw["duplicatesIgnored"]) ?? 0,
    outOfOrderBuffered: safeNumber(raw["outOfOrderBuffered"]) ?? 0,
    providerBatches: sanitizeBatchDiagnostics(raw["providerBatches"], secrets),
  };
}

// ----------------------------------------------------------- provider view

export function sanitizeProviderStatus(
  raw: unknown,
  runtimeRaw: unknown,
  secrets: SecretList = [],
): Omit<AutomationProviderStatusResult, "apiVersion"> {
  const view = isRecord(raw) ? raw : {};
  const provider = isRecord(view["provider"]) ? view["provider"] : null;
  const runtime = sanitizeProviderInfo(runtimeRaw);
  return {
    configured: view["configured"] === true || runtime.configured,
    saved: view["saved"] === true,
    credentialStatus:
      typeof view["credentialStatus"] === "string"
        ? view["credentialStatus"]
        : "not-configured",
    keychainAvailable: view["keychainAvailable"] === true,
    provider:
      provider === null
        ? null
        : {
            label: redactText(provider["label"], secrets, 128),
            providerId: safeString(provider["providerId"], secrets, 64) ?? "",
            baseUrl: typeof provider["baseUrl"] === "string" ? sanitizeUrl(provider["baseUrl"], secrets) : "",
            model: safeString(provider["model"], secrets, 128) ?? "",
            networkEnabled: provider["networkEnabled"] === true,
            allowLoopbackHttp: provider["allowLoopbackHttp"] === true,
            allowPrivateNetwork: provider["allowPrivateNetwork"] === true,
          },
    runtime,
  };
}

// --------------------------------------------------------------- review

function sanitizeReviewFile(
  raw: unknown,
  includeContent: boolean,
  secrets: SecretList,
): AutomationReviewFileMetadata {
  const file = isRecord(raw) ? raw : {};
  const rawText = typeof file["text"] === "string" ? file["text"] : null;
  const bounded = rawText === null ? null : boundReviewText(rawText, secrets);
  const included = includeContent && bounded !== null;
  return {
    present: !(file["missing"] === true) && (rawText !== null || file["hash"] !== undefined),
    missing: file["missing"] === true,
    binary: file["binary"] === true,
    bytes: safeNumber(file["bytes"]),
    hash: safeHash(file["hash"]),
    truncated: file["truncated"] === true || (bounded?.truncated ?? false),
    contentIncluded: included,
    contentTruncated: included ? (bounded?.truncated ?? false) : false,
    text: included ? (bounded?.text ?? null) : null,
  };
}

function boundReviewText(
  text: string,
  secrets: SecretList,
): { text: string; truncated: boolean } {
  const redacted = redactText(text, secrets, Number.MAX_SAFE_INTEGER);
  const bytes = Buffer.from(redacted, "utf8");
  if (bytes.length <= AUTOMATION_MAX_REVIEW_CONTENT_BYTES) {
    return { text: redacted, truncated: false };
  }
  const slice = bytes.subarray(0, AUTOMATION_MAX_REVIEW_CONTENT_BYTES).toString("utf8");
  return { text: slice, truncated: true };
}

function sanitizeReviewDiff(
  raw: unknown,
  includeContent: boolean,
  secrets: SecretList,
): AutomationReviewDiffMetadata | null {
  if (!isRecord(raw)) return null;
  const rawText = typeof raw["text"] === "string" ? raw["text"] : "";
  const bounded = boundReviewText(rawText, secrets);
  const included = includeContent;
  return {
    source: safeString(raw["source"], secrets, 64) ?? "",
    addedLines: safeNumber(raw["addedLines"]) ?? 0,
    removedLines: safeNumber(raw["removedLines"]) ?? 0,
    binary: raw["binary"] === true,
    contentIncluded: included,
    contentTruncated: included ? bounded.truncated : false,
    text: included ? bounded.text : null,
  };
}

export function sanitizeReviewDocument(
  raw: unknown,
  includeContent: boolean,
  secrets: SecretList = [],
): Omit<AutomationReviewResult, "apiVersion"> {
  const document = isRecord(raw) ? raw : {};
  return {
    toolCallId: safeString(document["toolCallId"], secrets, 128) ?? "",
    runId: safeString(document["runId"], secrets, 128) ?? "",
    toolName: safeString(document["toolName"], secrets, 32) ?? "unknown",
    targetPath: safePath(document["targetPath"], secrets) ?? "",
    baseContentHash: safeHash(document["baseContentHash"]),
    postContentHash: safeHash(document["postContentHash"]),
    preImageRef: safeHash(document["preImageRef"]),
    proposalHash: safeHash(document["proposalHash"]),
    source: safeString(document["source"], secrets, 64) ?? "unavailable",
    note: redactText(document["note"], secrets, 1_024),
    directorySync: safeString(document["directorySync"], secrets, 64),
    verification: safeString(document["verification"], secrets, 64),
    drift: safeBoolean(document["drift"]),
    contentAuthorized: includeContent,
    contentLimitBytes: AUTOMATION_MAX_REVIEW_CONTENT_BYTES,
    before: sanitizeReviewFile(document["before"], includeContent, secrets),
    after: sanitizeReviewFile(document["after"], includeContent, secrets),
    diff: sanitizeReviewDiff(document["diff"], includeContent, secrets),
  };
}

// ------------------------------------------------------ control outcomes

const SAFE_RESULT_KEYS = new Set([
  "runId",
  "replayed",
  "seq",
  "status",
  "state",
  "toolCallId",
  "proposalHash",
  "commandId",
  "outcome",
  "count",
  "mode",
  "phase",
  "runtimeState",
  "sidecarPid",
  "backendPid",
  "headSeq",
  "bootId",
]);

function sanitizeResultValue(
  value: unknown,
  secrets: SecretList,
  depth: number,
): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") return redactText(value, secrets, 512);
  if (depth >= 2) return null;
  if (Array.isArray(value)) {
    return value
      .slice(0, 32)
      .map(item => sanitizeResultValue(item, secrets, depth + 1));
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!SAFE_RESULT_KEYS.has(key) && !/^[a-z][A-Za-z0-9]{0,31}$/.test(key)) continue;
      if (!SAFE_RESULT_KEYS.has(key)) continue;
      result[key] = sanitizeResultValue(item, secrets, depth + 1);
    }
    return result;
  }
  return null;
}

/** Sanitize a product CommandOutcome. Only allowlisted scalar fields survive. */
export function sanitizeCommandOutcome(
  raw: unknown,
  secrets: SecretList = [],
): AutomationControlOutcome {
  const outcome = isRecord(raw) ? raw : {};
  const ok = outcome["ok"] === true;
  const resultRaw = isRecord(outcome["result"]) ? outcome["result"] : null;
  const result: Record<string, unknown> | null = resultRaw === null ? null : {};
  if (resultRaw !== null && result !== null) {
    for (const [key, value] of Object.entries(resultRaw)) {
      if (!SAFE_RESULT_KEYS.has(key)) continue;
      result[key] = sanitizeResultValue(value, secrets, 0);
    }
  }
  const runIdValue =
    result?.["runId"] ??
    (isRecord(outcome["result"]) ? outcome["result"]["runId"] : undefined);
  return {
    ok,
    commandId: safeHash(outcome["commandId"]),
    replayed: outcome["replayed"] === true,
    result,
    error:
      outcome["error"] === null || outcome["error"] === undefined
        ? null
        : sanitizeError(outcome["error"], secrets),
    runId: typeof runIdValue === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(runIdValue)
      ? runIdValue
      : null,
  };
}
