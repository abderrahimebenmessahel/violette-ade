import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  CANON_VERSION,
  buildEventDraft,
  computeCanonRowHash,
  decodeCanonFrames,
  encodeCanonFrame,
  type CanonRow,
  type EventPayloads,
  type EventType,
} from "@violette/contracts";

export const PROJECT_ID = "review-project";
export const TASK_ID = "review-task";

export async function newDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `violette-adv-${name}-`));
}

export const CONFIG = {
  objective: "adversarial review",
  message: "make the requested change",
};

export type ReopenResult =
  | { ok: true; system: Awaited<ReturnType<typeof import("@violette/conformance").referenceTarget.create>> }
  | { ok: false; code: string | undefined; message: string };

/** Reopens a branch and turns the failure into data instead of a throw. */
export async function tryReopen(dir: string): Promise<ReopenResult> {
  const { referenceTarget } = await import("@violette/conformance");
  try {
    return { ok: true, system: await referenceTarget.create({ dir }) };
  } catch (error) {
    return {
      ok: false,
      code: (error as { code?: string }).code,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Reads every verified frame in the branch (or an empty list). */
export async function readBranchRows(canonPath: string): Promise<CanonRow[]> {
  try {
    const bytes = await readFile(canonPath);
    const decoded = decodeCanonFrames(bytes, "main");
    if (decoded.failures.length > 0) {
      throw new Error(`branch does not verify: ${decoded.failures[0]?.kind}`);
    }
    return decoded.rows;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Appends a well-formed, chain-correct framed row to the branch. This models a
 * torn *multi-event* recovery: the runtime wrote this row and then died before
 * the event that should have followed it.
 */
export async function appendRow<T extends EventType>(
  appendBytes: (bytes: string) => Promise<void>,
  canonPath: string,
  type: T,
  payload: EventPayloads[T],
  runId: string,
): Promise<number> {
  const rows = await readBranchRows(canonPath);
  const seq = rows.length;
  const previous = rows.at(-1);
  const draft = buildEventDraft<T>({
    type,
    payload,
    eventId: randomUUID(),
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    runId,
    timestamp: new Date().toISOString(),
    commandId: null,
  });
  const envelope = { ...draft, seq, canonRef: { branchId: "main", rowIndex: seq } };
  const rowHash = computeCanonRowHash(
    CANON_VERSION,
    "main",
    seq,
    previous?.rowHash ?? null,
    envelope as never,
  );
  const frame = encodeCanonFrame({
    canonVersion: CANON_VERSION,
    branchId: "main",
    rowIndex: seq,
    prevRowHash: previous?.rowHash ?? null,
    rowHash,
    envelope: envelope as never,
  });
  await appendBytes(frame.text);
  return seq;
}
