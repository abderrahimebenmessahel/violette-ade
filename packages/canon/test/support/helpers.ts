import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  RACE_DOCTRINE,
  buildEventDraft,
  sha256Hex,
  type DurableEventDraft,
  type EventPayloads,
  type EventType,
} from "@violette/contracts";
import { CanonStore, type CanonStoreOptions } from "../../dist/index.js";

export const PROJECT_ID = "a2-project";
export const TASK_ID = "a2-task";
export const RUN_ID = "run-1";
export const BRANCH_ID = "main";

export async function tempDir(prefix = "violette-a2-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function disposeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

export function draft<T extends EventType>(
  type: T,
  payload: EventPayloads[T],
  overrides: { taskId?: string | null; runId?: string | null; commandId?: string | null } = {},
): DurableEventDraft {
  return buildEventDraft<T>({
    type,
    payload,
    eventId: randomUUID(),
    projectId: PROJECT_ID,
    taskId: overrides.taskId === undefined ? TASK_ID : overrides.taskId,
    runId: overrides.runId === undefined ? RUN_ID : overrides.runId,
    commandId: overrides.commandId ?? null,
    timestamp: new Date().toISOString(),
  }) as DurableEventDraft;
}

export function runtimeStartedDraft(overrides: { runtimeId?: string } = {}): DurableEventDraft {
  return draft(
    "runtime.started",
    {
      runtimeId: overrides.runtimeId ?? randomUUID(),
      contractVersion: "2.0.0",
      platform:
        process.platform === "win32"
          ? "win32"
          : process.platform === "linux"
            ? "linux"
            : process.platform === "darwin"
              ? "darwin"
              : "other",
      nodeVersion: process.version,
      pid: process.pid,
    },
    { taskId: null, runId: null },
  );
}

export function runStartedDraft(objective = "do the task"): DurableEventDraft {
  return draft("run.started", {
    objective,
    policy: { approvalMode: "mutations_only", maxOutputBytes: 65536, maxToolIterations: 8 },
  });
}

export function userMessageDraft(text = "hello"): DurableEventDraft {
  return draft("user.message", {
    text,
    textHash: sha256Hex(Buffer.from(text, "utf8")),
    bytes: Buffer.byteLength(text, "utf8"),
  });
}

export function sessionSummaryDraft(summary = "summary"): DurableEventDraft {
  return draft("session.summary_appended", {
    summary,
    summaryHash: sha256Hex(Buffer.from(summary, "utf8")),
    bytes: Buffer.byteLength(summary, "utf8"),
  });
}

export function toolStartedDraft(toolCallId = randomUUID(), targetPath = "a.txt"): DurableEventDraft {
  return draft("tool.started", {
    toolCallId,
    commandId: randomUUID(),
    toolName: "write",
    proposalHash: sha256Hex(Buffer.from(`proposal-${toolCallId}`)),
    targetPath,
    baseContentHash: sha256Hex(Buffer.from("base")),
    plannedPostContentHash: sha256Hex(Buffer.from("post")),
    preImageRef: sha256Hex(Buffer.from("preimage")),
    tempFileName: ".violette-tmp-test",
    raceDoctrine: RACE_DOCTRINE,
  });
}

export function toolFinishedDraft(toolCallId: string, targetPath = "a.txt"): DurableEventDraft {
  return draft("tool.finished", {
    toolCallId,
    commandId: randomUUID(),
    toolName: "write",
    proposalHash: sha256Hex(Buffer.from(`proposal-${toolCallId}`)),
    targetPath,
    postContentHash: sha256Hex(Buffer.from("post")),
    result: null,
    read: null,
    patch: null,
    directorySync: "unsupported_platform",
    verification: "content_hash",
  });
}

export async function openStore(
  dir: string,
  overrides: Partial<CanonStoreOptions> = {},
): Promise<CanonStore> {
  const store = new CanonStore({ dir, branchId: BRANCH_ID, ...overrides });
  await store.init();
  return store;
}

/**
 * Constructs a read-only store without `init()`. `init()` verifies the branch
 * and throws on corruption, so a verification test must scan the file before
 * deciding whether the branch is openable.
 */
export function newStore(
  dir: string,
  overrides: Partial<CanonStoreOptions> = {},
): CanonStore {
  return new CanonStore({ dir, branchId: BRANCH_ID, lock: false, ...overrides });
}

export async function seedRows(store: CanonStore): Promise<void> {
  await store.append(runtimeStartedDraft());
  await store.append(runStartedDraft());
  await store.append(userMessageDraft("make the requested change"));
}

export async function appendRaw(dir: string, text: string, branchId = BRANCH_ID): Promise<void> {
  const path = join(dir, `${encodeURIComponent(branchId)}.branch`);
  const { appendFile } = await import("node:fs/promises");
  await appendFile(path, text, "utf8");
}

export async function readRaw(dir: string, branchId = BRANCH_ID): Promise<Buffer> {
  return readFile(join(dir, `${encodeURIComponent(branchId)}.branch`));
}

export async function writeLock(dir: string, value: unknown, branchId = BRANCH_ID): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${encodeURIComponent(branchId)}.lock`),
    JSON.stringify(value),
    "utf8",
  );
}

export function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}
