/**
 * Backend-only command proposal reader (COMMAND_TOOL_INTERFACE §5).
 *
 * The trusted backend obtains `sessionTaskId` from the selected-task session,
 * never from the renderer. This reader validates the proposalRef as SHA-256,
 * reads only that task's blob store, parses the canonical stored proposal,
 * verifies its scope/arguments and recomputes the canonical ProposalCore hash
 * against `expectedProposalHash`. It returns only `CommandProposalDetail` for
 * display (never runId/projectId or raw blob bytes). It is never exposed via
 * the runtime wire or Automation.
 */
import {
  COMMAND_MAX_COMMAND_BYTES,
  COMMAND_MAX_CWD_CHARS,
  COMMAND_MAX_TIMEOUT_MS,
  COMMAND_MIN_TIMEOUT_MS,
  type NormalizedCommandToolArguments,
} from "../common/contracts";
import type {
  CommandProposalDetail,
  CommandProposalReadResult,
  CommandProposalReader,
} from "../common/command-view-model";
import { readVerifiedCommandBlob, sha256Hex } from "./command-blob";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const COMMAND_SINGLE_LINE =
  /^[^\u0000-\u0008\u000A-\u001F\u007F\u0085\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u2069]*$/;
const TIMESTAMP_UTC =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

export interface CommandProposalTaskScope {
  projectId: string;
  taskId: string;
  blobDir: string;
}

export type CommandProposalTaskResolver = (
  sessionTaskId: string,
) => CommandProposalTaskScope | null;

/** Canonical JSON mirroring packages/contracts/src/canonical-json.ts. */
export function canonicalProposalJson(value: unknown): string {
  const encode = (input: unknown, at: string): string => {
    if (input === null) return "null";
    switch (typeof input) {
      case "boolean":
        return input ? "true" : "false";
      case "string":
        return JSON.stringify(input);
      case "number":
        if (!Number.isFinite(input)) {
          throw new Error(`non-finite number at ${at}`);
        }
        if (!Number.isSafeInteger(input)) {
          throw new Error(`non-integer or unsafe number at ${at}`);
        }
        return Object.is(input, -0) ? "0" : String(input);
      case "undefined":
      case "bigint":
      case "function":
      case "symbol":
        throw new Error(`unsupported type ${typeof input} at ${at}`);
      case "object":
        break;
      default:
        throw new Error(`unsupported type ${typeof input} at ${at}`);
    }
    if (Array.isArray(input)) {
      return `[${input
        .map((element, index) => {
          if (element === undefined) {
            throw new Error(`undefined array element at ${at}[${index}]`);
          }
          return encode(element, `${at}[${index}]`);
        })
        .join(",")}]`;
    }
    const prototype: unknown = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(`non-plain object at ${at}`);
    }
    const record = input as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child === undefined) {
        throw new Error(`undefined property at ${at}.${key}`);
      }
      parts.push(`${JSON.stringify(key)}:${encode(child, `${at}.${key}`)}`);
    }
    return `{${parts.join(",")}}`;
  };
  return encode(value, "");
}

export function computeCommandProposalHash(core: {
  kind: "violette.tool-proposal";
  contractVersion: "2.1.0";
  projectId: string;
  taskId: string;
  runId: string;
  toolName: "command";
  arguments: NormalizedCommandToolArguments;
  baseContentHash: null;
}): string {
  return sha256Hex(canonicalProposalJson(core));
}

function isValidCommandText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0) return false;
  if (!COMMAND_SINGLE_LINE.test(value)) return false;
  return Buffer.byteLength(value, "utf8") <= COMMAND_MAX_COMMAND_BYTES;
}

export function isCanonicalCommandCwd(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > COMMAND_MAX_CWD_CHARS) {
    return false;
  }
  if (value === ".") return true;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (value.includes("\\")) return false;
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
  const parts = value.split("/");
  if (parts.some(part => part.length === 0 || part === "." || part === "..")) return false;
  return true;
}

function isValidArguments(value: unknown): value is NormalizedCommandToolArguments {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 3 ||
    !keys.includes("command") ||
    !keys.includes("cwd") ||
    !keys.includes("timeoutMs")
  ) {
    return false;
  }
  const timeoutMs = record["timeoutMs"];
  return (
    isValidCommandText(record["command"]) &&
    isCanonicalCommandCwd(record["cwd"]) &&
    typeof timeoutMs === "number" &&
    Number.isSafeInteger(timeoutMs) &&
    timeoutMs >= COMMAND_MIN_TIMEOUT_MS &&
    timeoutMs <= COMMAND_MAX_TIMEOUT_MS
  );
}

const STORED_PROPOSAL_KEYS = new Set([
  "kind",
  "contractVersion",
  "projectId",
  "taskId",
  "runId",
  "toolName",
  "arguments",
  "baseContentHash",
  "proposalHash",
  "toolCallId",
  "createdAt",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * True when a renderer request attempts to supply its own taskId. The trusted
 * selected-task session is the only task authority; callers are refused.
 */
export function requestHasCallerTaskId(input: unknown): boolean {
  return isRecord(input) && Object.prototype.hasOwnProperty.call(input, "taskId");
}

export class CommandProposalReaderImpl implements CommandProposalReader {
  constructor(protected readonly resolveTask: CommandProposalTaskResolver) {}

  async readCommandProposal(input: {
    sessionTaskId: string;
    toolCallId: string;
    proposalRef: string;
    expectedProposalHash: string;
  }): Promise<CommandProposalReadResult> {
    const mismatch = (message: string): CommandProposalReadResult => ({
      ok: false,
      error: { code: "PROPOSAL_HASH_MISMATCH", message },
    });
    if (
      typeof input !== "object" ||
      input === null ||
      typeof input.sessionTaskId !== "string" ||
      input.sessionTaskId.length === 0
    ) {
      return {
        ok: false,
        error: { code: "PROPOSAL_NOT_FOUND", message: "No task is selected for this session." },
      };
    }
    if (typeof input.toolCallId !== "string" || input.toolCallId.length === 0) {
      return {
        ok: false,
        error: { code: "PROPOSAL_NOT_FOUND", message: "A toolCallId is required." },
      };
    }
    if (
      typeof input.expectedProposalHash !== "string" ||
      !SHA256_HEX.test(input.expectedProposalHash)
    ) {
      return mismatch("The expected proposal hash is not a SHA-256 hex digest.");
    }
    if (typeof input.proposalRef !== "string" || !SHA256_HEX.test(input.proposalRef)) {
      return {
        ok: false,
        error: {
          code: "PATH_ESCAPE",
          message: "The proposal reference is not a SHA-256 hex digest.",
        },
      };
    }

    // The resolver is the trusted session-to-task binding. Never fall back to
    // another task; a resolver returning a different task is refused.
    let scope: CommandProposalTaskScope | null = null;
    try {
      scope = this.resolveTask(input.sessionTaskId);
    } catch {
      scope = null;
    }
    if (
      scope === null ||
      scope.taskId !== input.sessionTaskId ||
      typeof scope.blobDir !== "string" ||
      scope.blobDir.length === 0
    ) {
      return {
        ok: false,
        error: {
          code: "PROPOSAL_NOT_FOUND",
          message: "No task-local proposal store is available for the selected task.",
        },
      };
    }

    const blob = await readVerifiedCommandBlob(scope.blobDir, input.proposalRef);
    if (!blob.ok) {
      if (blob.code === "PATH_ESCAPE") {
        return { ok: false, error: { code: "PATH_ESCAPE", message: blob.message } };
      }
      if (blob.code === "HASH_MISMATCH") {
        return mismatch("The local proposal blob failed content-address verification.");
      }
      return {
        ok: false,
        error: { code: "PROPOSAL_NOT_FOUND", message: "The local proposal blob was not found." },
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(blob.bytes.toString("utf8"));
    } catch {
      return mismatch("The local proposal blob is not valid JSON.");
    }
    if (!isRecord(parsed)) return mismatch("The local proposal blob is not an object.");
    for (const key of Object.keys(parsed)) {
      if (!STORED_PROPOSAL_KEYS.has(key)) {
        return mismatch("The local proposal blob contains an unexpected field.");
      }
    }
    if (
      parsed["kind"] !== "violette.tool-proposal" ||
      parsed["contractVersion"] !== "2.1.0" ||
      parsed["toolName"] !== "command" ||
      parsed["baseContentHash"] !== null
    ) {
      return mismatch("The local proposal is not a 2.1.0 command proposal.");
    }
    if (
      typeof parsed["projectId"] !== "string" ||
      typeof parsed["taskId"] !== "string" ||
      typeof parsed["runId"] !== "string" ||
      typeof parsed["toolCallId"] !== "string" ||
      typeof parsed["proposalHash"] !== "string" ||
      typeof parsed["createdAt"] !== "string"
    ) {
      return mismatch("The local proposal is missing required fields.");
    }
    if (
      parsed["projectId"] !== scope.projectId ||
      parsed["taskId"] !== scope.taskId ||
      parsed["toolCallId"] !== input.toolCallId
    ) {
      return mismatch("The local proposal scope does not match the selected task and tool call.");
    }
    if (parsed["runId"].length === 0) {
      return mismatch("The local proposal has no run id.");
    }
    if (!TIMESTAMP_UTC.test(parsed["createdAt"])) {
      return mismatch("The local proposal has an invalid creation timestamp.");
    }
    if (!isValidArguments(parsed["arguments"])) {
      return mismatch("The local proposal arguments are not normalized command arguments.");
    }
    const argumentsValue = parsed["arguments"] as NormalizedCommandToolArguments;
    if (!SHA256_HEX.test(parsed["proposalHash"])) {
      return mismatch("The local proposal hash is not a SHA-256 hex digest.");
    }
    let recomputed: string;
    try {
      recomputed = computeCommandProposalHash({
        kind: "violette.tool-proposal",
        contractVersion: "2.1.0",
        projectId: parsed["projectId"],
        taskId: parsed["taskId"],
        runId: parsed["runId"],
        toolName: "command",
        arguments: argumentsValue,
        baseContentHash: null,
      });
    } catch {
      return mismatch("The local proposal failed hash recomputation.");
    }
    if (
      recomputed !== input.expectedProposalHash ||
      parsed["proposalHash"] !== input.expectedProposalHash ||
      recomputed !== parsed["proposalHash"]
    ) {
      return mismatch("The local proposal does not match the expected proposal hash.");
    }

    const detail: CommandProposalDetail = {
      taskId: parsed["taskId"],
      toolCallId: parsed["toolCallId"],
      proposalHash: parsed["proposalHash"],
      toolName: "command",
      contractVersion: "2.1.0",
      normalizedArguments: {
        command: argumentsValue.command,
        cwd: argumentsValue.cwd,
        timeoutMs: argumentsValue.timeoutMs,
      },
      baseContentHash: null,
      createdAt: parsed["createdAt"],
    };
    return { ok: true, detail, proposalRef: input.proposalRef };
  }
}


export { SHA256_HEX as COMMAND_SHA256_HEX };
