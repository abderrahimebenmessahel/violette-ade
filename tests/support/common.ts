import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CANON_VERSION,
  buildCommandEnvelope,
  buildEventDraft,
  computeCanonRowHash,
  encodeCanonFrame,
  newUuid,
  sha256Hex,
  type CommandPayloads,
  type CommandType,
  type EventEnvelope,
  type EventPayloads,
  type EventType,
  type JsonValue,
} from "@violette/contracts";
import type { ConformanceSystem } from "@violette/conformance";
import type {
  PipeInitializeResult,
  PipeRpcClient,
  PipeSubscription,
} from "@violette/verification";

export function hashOf(text: string): string {
  return sha256Hex(Buffer.from(text, "utf8"));
}

/**
 * A configured crash may surface as an Error or as a typed VioletteError object,
 * depending on the target adapter. Both are acceptable evidence that the
 * injected process death fired; the durable state is what the case asserts.
 */
export function isCrashError(error: unknown): boolean {
  return (
    error instanceof Error ||
    (typeof error === "object" && error !== null)
  );
}

export async function writeAtRoot(root: string, relative: string, content: string): Promise<string> {
  const absolute = path.join(root, ...relative.split("/"));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
  return hashOf(content);
}

export async function readAtRoot(root: string, relative: string): Promise<string | null> {
  try {
    return await readFile(path.join(root, ...relative.split("/")), "utf8");
  } catch {
    return null;
  }
}

export function commandEnvelope<TType extends CommandType>(input: {
  type: TType;
  payload: CommandPayloads[TType];
  projectId: string;
  taskId: string;
  runId: string | null;
  commandId?: string;
}): JsonValue {
  return buildCommandEnvelope({
    type: input.type,
    payload: input.payload,
    commandId: input.commandId ?? newUuid(),
    projectId: input.projectId,
    taskId: input.taskId,
    runId: input.runId,
    timestamp: new Date().toISOString(),
  }) as unknown as JsonValue;
}

export async function pipeInitialize(client: PipeRpcClient): Promise<PipeInitializeResult> {
  return client.initialize();
}

export async function pipeStartTask(
  client: PipeRpcClient,
  init: PipeInitializeResult,
  message: string,
): Promise<{ runId: string; seq: number }> {
  return client.request<{ runId: string; seq: number }>("violette/command", {
    envelope: commandEnvelope({
      type: "command.task.start",
      payload: { objective: "A6 integration flow", message },
      projectId: init.projectId,
      taskId: init.taskId,
      runId: null,
    }),
  });
}

export async function pipeProposeWrite(
  client: PipeRpcClient,
  init: PipeInitializeResult,
  runId: string,
  filePath: string,
  content: string,
  baseContentHash: string,
): Promise<{ toolCallId: string; proposalHash: string; state: string }> {
  return client.request("violette/command", {
    envelope: commandEnvelope({
      type: "command.tool.propose",
      payload: {
        toolName: "write",
        arguments: { path: filePath, content, baseContentHash },
      },
      projectId: init.projectId,
      taskId: init.taskId,
      runId,
    }),
  });
}

export async function pipeDecide(
  client: PipeRpcClient,
  init: PipeInitializeResult,
  runId: string,
  toolCallId: string,
  proposalHash: string,
  decision: "approve" | "deny",
): Promise<{ state: string }> {
  return client.request("violette/command", {
    envelope: commandEnvelope({
      type: "command.tool.decide",
      payload: { toolCallId, proposalHash, decision, approvalId: null, reason: null },
      projectId: init.projectId,
      taskId: init.taskId,
      runId,
    }),
  });
}

export async function pipeExecute(
  client: PipeRpcClient,
  init: PipeInitializeResult,
  runId: string,
  toolCallId: string,
  proposalHash: string,
): Promise<{ status: string; error?: { code?: string } | null }> {
  return client.request("violette/command", {
    envelope: commandEnvelope({
      type: "command.tool.execute",
      payload: { toolCallId, proposalHash },
      projectId: init.projectId,
      taskId: init.taskId,
      runId,
    }),
  });
}

/**
 * Read every durable event currently in the branch through a fresh subscription.
 * `subscribe(afterSeq)` delivers seq > afterSeq, so -1 is required to include 0.
 */
export async function collectAll(
  client: PipeRpcClient,
  headSeq: number,
  timeoutMs = 30_000,
): Promise<EventEnvelope[]> {
  const subscription: PipeSubscription = await client.subscribe(-1);
  const events: EventEnvelope[] = [];
  try {
    for (let index = 0; index <= headSeq; index += 1) {
      events.push(await subscription.next(timeoutMs));
    }
  } finally {
    await client.unsubscribe(subscription.subscriptionId).catch(() => undefined);
  }
  return events;
}

export function assertSeqContiguous(
  events: readonly EventEnvelope[],
  startSeq = 0,
): void {
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    assert.ok(event !== undefined, `event ${index} is missing`);
    assert.equal(event.seq, startSeq + index, `event ${index} has a non-contiguous seq`);
    assert.equal(event.canonRef.rowIndex, event.seq, `event ${index} seq/canonRef mismatch`);
  }
}

export function assertNoDuplicateIds(events: readonly EventEnvelope[]): void {
  const ids = new Set<string>();
  for (const event of events) {
    assert.equal(ids.has(event.eventId), false, `duplicate eventId ${event.eventId}`);
    ids.add(event.eventId);
  }
}

/**
 * Append a chain-correct fabricated durable row through the target's
 * corruption hook. Used to model a crash between two events the runtime writes
 * together. Layout-independent: it reads the branch head through verifyCanon.
 */
export async function appendFramedRow<TType extends EventType>(
  system: ConformanceSystem,
  type: TType,
  payload: EventPayloads[TType],
  runId: string,
): Promise<number> {
  const verify = await system.verifyCanon();
  if (!verify.ok) throw new Error("branch does not verify before fabrication");
  const events = await system.events();
  const last = events.at(-1);
  const branchId = last?.canonRef.branchId ?? "main";
  const projectId = last?.projectId ?? "violette-project";
  const taskId = last?.taskId ?? "task-1";
  const seq = verify.rows;
  assert.equal(last === undefined ? 0 : last.seq + 1, seq, "branch head and seq disagree");
  const draft = buildEventDraft({
    type,
    payload,
    eventId: newUuid(),
    projectId,
    taskId,
    runId,
    timestamp: new Date().toISOString(),
    commandId: null,
  });
  const envelope = {
    ...draft,
    seq,
    canonRef: { branchId, rowIndex: seq },
  } as EventEnvelope;
  const rowHash = computeCanonRowHash(
    CANON_VERSION,
    branchId,
    seq,
    verify.lastRowHash,
    envelope,
  );
  const frame = encodeCanonFrame({
    canonVersion: CANON_VERSION,
    branchId,
    rowIndex: seq,
    prevRowHash: verify.lastRowHash,
    rowHash,
    envelope,
  });
  if (system.hooks.appendCanonBytes === undefined) {
    throw new Error("target does not expose the Canon corruption hook");
  }
  await system.hooks.appendCanonBytes(frame.text);
  return seq;
}

/** Wait until the runtime has produced at least `count` stream frames. */
export async function waitForStreamFrames(
  system: ConformanceSystem,
  count: number,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (system.streamFrames().length < count) {
    if (Date.now() >= deadline) {
      throw new Error(
        `timed out waiting for ${count} provider stream frame(s); saw ${system.streamFrames().length}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
